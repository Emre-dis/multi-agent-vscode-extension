import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { spawn, ChildProcessWithoutNullStreams } from 'child_process';

function getPythonExecutable(): string {
  const configured = vscode.workspace.getConfiguration('hive').get<string>('pythonPath')?.trim();
  return configured || (process.platform === 'win32' ? 'python' : 'python3');
}

export class SwarmBridge {
  private currentProcess: ChildProcessWithoutNullStreams | null = null;
  private logFilePath: string | null = null;

  public isRunning(): boolean {
    return this.currentProcess !== null;
  }

  public getLogFilePath(): string | null {
    return this.logFilePath;
  }

  public async ensureWorkspaceConfig(workspacePath: string): Promise<void> {
    const configPath = path.join(workspacePath, 'swarm-config.yaml');

    if (!fs.existsSync(configPath)) {
      const defaultConfig = `workspace: "${workspacePath.replace(/\\/g, '/')}"
preset: "quick"
model: "default"
permission_mode: "on-request"
`;
      fs.writeFileSync(configPath, defaultConfig, 'utf8');
    }

    const swarmDir = path.join(workspacePath, '.swarm');
    if (!fs.existsSync(swarmDir)) {
      fs.mkdirSync(swarmDir, { recursive: true });
    }

    const logsDir = path.join(swarmDir, 'logs');
    if (!fs.existsSync(logsDir)) {
      fs.mkdirSync(logsDir, { recursive: true });
    }
  }

  public async runTask(
    workspacePath: string,
    mission: string,
    outputChannel: vscode.OutputChannel
  ): Promise<void> {
    if (this.currentProcess) {
      throw new Error('Zaten çalışan bir görev var.');
    }

    await this.ensureWorkspaceConfig(workspacePath);

    const logFilePath = path.join(
      workspacePath,
      '.swarm',
      'logs',
      `run-${Date.now()}.log`
    );
    this.logFilePath = logFilePath;

    const logStream = fs.createWriteStream(logFilePath, { flags: 'a' });

    // Basit ve değiştirilebilir komut akışı:
    // 1) planner.py
    // 2) orchestrator.py
    //
    // İlk MVP için tek komutla başlatıyoruz.
    // Gerekirse arkadaşlarının kurduğu yapıya göre burada düzenleriz.

    const pythonCommand = process.platform === 'win32' ? 'python' : 'python3';
    const args = ['orchestrator.py', mission, '--yes'];

    outputChannel.appendLine(`[Hive] Starting in: ${workspacePath}`);
    outputChannel.appendLine(`[Hive] Command: ${pythonCommand} ${args.join(' ')}`);

    const swarmRoot = path.join(
  __dirname,
  '..',
  'backend',
  'antigravity-swarm'
);

const pythonPath = getPythonExecutable();

const child = spawn(pythonPath, ['scripts/orchestrator.py', '--yes'], {
  cwd: swarmRoot,
  shell: false,
  env: {
    ...process.env,
    GEMINI_PATH: 'C:\\Users\\Disem\\AppData\\Roaming\\npm\\gemini.cmd'
  }
});

    this.currentProcess = child;

    child.stdout.on('data', (data: Buffer) => {
      const text = data.toString();
      outputChannel.append(text);
      logStream.write(text);
    });

    child.stderr.on('data', (data: Buffer) => {
      const text = data.toString();
      outputChannel.append(text);
      logStream.write(text);
    });

    child.on('close', (code) => {
      outputChannel.appendLine(`\n[Hive] Process exited with code ${code}`);
      logStream.write(`\n[Hive] Process exited with code ${code}\n`);
      logStream.end();
      this.currentProcess = null;
    });

    child.on('error', (err) => {
      outputChannel.appendLine(`[Hive] Error: ${err.message}`);
      logStream.write(`[Hive] Error: ${err.message}\n`);
      logStream.end();
      this.currentProcess = null;
    });
  }

  public stopTask(outputChannel: vscode.OutputChannel): void {
    if (!this.currentProcess) {
      outputChannel.appendLine('[Hive] No running process.');
      return;
    }

    this.currentProcess.kill();
    outputChannel.appendLine('[Hive] Process stopped.');
    this.currentProcess = null;
  }
}
