import { spawn, ChildProcess } from 'child_process';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as crypto from 'crypto';
import * as path from 'path';
import { ChatBackend, ChatRequest } from './ChatBackend';

function getPythonExecutable(): string {
  const configured = vscode.workspace.getConfiguration('hive').get<string>('pythonPath')?.trim();
  return configured || (process.platform === 'win32' ? 'python' : 'python3');
}

function isExecutablePath(value: string): boolean {
  return value.includes('/') || value.includes('\\') || path.isAbsolute(value);
}

export class ChatBackendRouter implements ChatBackend {
  private process: ChildProcess | null = null;
  private ready = false;
  private queue: Array<{ payload: string; resolve: (val: string) => void }> = [];
  private buffer = '';
  private currentResolve: ((val: string) => void) | null = null;

  // Dosya içeriği cache: filePath → { hash, content }
  private fileCache = new Map<string, { hash: string; content: string }>();

  private readonly extensionRoot = path.resolve(__dirname, '..');
  private readonly pythonExe = getPythonExecutable();
  private readonly bridgePath = path.join(
    path.resolve(__dirname, '..'),
    'backend', 'bridge', 'hive_bridge.py'
  );

  // ── Persistent process başlat ────────────────────────────────────────────
  private startProcess(): void {
    if (!fs.existsSync(this.bridgePath)) {
      return;
    }

    this.process = spawn(this.pythonExe, [this.bridgePath, '--persistent'], {
      cwd: this.extensionRoot,
      shell: false,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
    });

    this.process.stdout?.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      const endMarker = '<<END>>';
      const idx = this.buffer.indexOf(endMarker);
      if (idx !== -1) {
        const response = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + endMarker.length);
        if (this.currentResolve) {
          this.currentResolve(response || 'Boş yanıt alındı.');
          this.currentResolve = null;
        }
        this.processQueue();
      }
    });

    this.process.on('error', () => {
      this.ready = false;
      this.process = null;
      if (this.currentResolve) {
        this.currentResolve('❌ Python bridge başlatılamadı.');
        this.currentResolve = null;
      }
    });

    this.process.on('close', () => {
      this.ready = false;
      this.process = null;
      if (this.currentResolve) {
        this.currentResolve('❌ Python bridge beklenmedik şekilde kapandı.');
        this.currentResolve = null;
      }
    });

    this.ready = true;
  }

  private ensureProcess(): boolean {
    if (!this.process || !this.ready) {
      this.startProcess();
    }
    return this.ready;
  }

  private processQueue(): void {
    if (this.queue.length === 0 || this.currentResolve) return;
    const next = this.queue.shift()!;
    this.currentResolve = next.resolve;
    this.process?.stdin?.write(next.payload + '\n', 'utf8');
  }

  // Hash bazlı dosya içeriği cache
  private getCachedContent(filePath: string, content: string): string {
    const hash = crypto.createHash('md5').update(content).digest('hex');
    const cached = this.fileCache.get(filePath);
    if (cached && cached.hash === hash) {
      return ''; // Değişmemiş — Python önceki içeriği kullanır
    }
    this.fileCache.set(filePath, { hash, content });
    return content;
  }

  public async send(request: ChatRequest): Promise<string> {
    if (isExecutablePath(this.pythonExe) && !fs.existsSync(this.pythonExe)) {
      return `❌ Python bulunamadı:\n${this.pythonExe}`;
    }
    if (!fs.existsSync(this.bridgePath)) {
      return `❌ Bridge bulunamadı:\n${this.bridgePath}`;
    }
    if (!this.ensureProcess()) {
      return '❌ Python bridge başlatılamadı.';
    }

    const safePrompt = request.prompt
      .replace(/[""]/g, '"')
      .replace(/['']/g, "'")
      .replace(/\u0000/g, '')
      .normalize('NFC');

    const fileContent = this.getCachedContent(request.filePath, request.fileContent);

    const payload = JSON.stringify({
      filePath:     request.filePath,
      fileName:     request.fileName,
      prompt:       safePrompt,
      modelId:      request.modelId,
      skillId:      request.skillId ?? 'none',
      fileContent,
      selectedText: request.selectedText,
      history:      request.history.slice(-8)
    });

    return new Promise<string>((resolve) => {
      this.queue.push({ payload, resolve });
      this.processQueue();
    });
  }

  public dispose(): void {
    this.process?.kill();
    this.process = null;
    this.ready = false;
  }
}
