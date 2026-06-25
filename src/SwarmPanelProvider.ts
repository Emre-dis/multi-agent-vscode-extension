import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { spawn, ChildProcess } from 'child_process';
import { DEFAULT_MODEL_ID, getAvailableModels } from './ModelRegistry';

function getPythonExecutable(): string {
  const configured = vscode.workspace.getConfiguration('hive').get<string>('pythonPath')?.trim();
  return configured || (process.platform === 'win32' ? 'python' : 'python3');
}

export interface Agent {
  id: string;
  name: string;
  modelId: string;
  folderPath: string | null;
  files: string[];
  chat: ChatMessage[];
  status: 'idle' | 'running' | 'error';
}

interface ChatMessage {
  role: 'user' | 'agent';
  content: string;
  timestamp: number;
}

class AgentTreeItem extends vscode.TreeItem {
  constructor(public readonly agent: Agent) {
    super(agent.name, vscode.TreeItemCollapsibleState.None);
    this.iconPath = new vscode.ThemeIcon(
      agent.status === 'running' ? 'sync~spin' : agent.status === 'error' ? 'error' : 'robot'
    );
    this.description = `${agent.status} · ${agent.modelId}`;
    this.tooltip = `${agent.name}\nKlasör: ${agent.folderPath || 'yok'}`;
    this.command = {
      command: 'hive.openAgent',
      title: 'Aç',
      arguments: [agent.id],
    };
  }
}

class SwarmTreeProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
  private _ev = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._ev.event;
  private agents: Agent[] = [];

  setAgents(a: Agent[]) {
    this.agents = a;
    this._ev.fire();
  }

  getTreeItem(e: vscode.TreeItem) {
    return e;
  }

  getChildren(): Thenable<vscode.TreeItem[]> {
    if (!this.agents.length) {
      const e = new vscode.TreeItem('Henüz agent yok');
      e.iconPath = new vscode.ThemeIcon('comment-discussion');
      return Promise.resolve([e]);
    }
    return Promise.resolve(this.agents.map((a) => new AgentTreeItem(a)));
  }
}

export class SwarmPanelProvider {
  private panel: vscode.WebviewPanel | null = null;
  private agents: Agent[] = [];
  private treeProvider = new SwarmTreeProvider();

  private bridge: ChildProcess | null = null;
  private bridgeReady = false;
  private bridgeBuf = '';
  private pending: ((v: string) => void) | null = null;
  private queue: { payload: string; resolve: (v: string) => void }[] = [];

  private readonly extRoot: string;
  private readonly pythonExe: string;
  private readonly bridgePath: string;

  constructor(private ctx: vscode.ExtensionContext) {
    this.extRoot = path.resolve(ctx.extensionPath);
    this.pythonExe = getPythonExecutable();
    this.bridgePath = path.join(this.extRoot, 'backend', 'bridge', 'hive_bridge.py');

    this.loadAgents();
    this.startBridge();
  }

  getTreeProvider() {
    return this.treeProvider;
  }

  dispose() {
    this.panel?.dispose();
    this.bridge?.kill();
    this.bridge = null;
    this.bridgeReady = false;
    this.pending = null;
    this.queue = [];
  }

  private loadAgents() {
    const saved = this.ctx.workspaceState.get<Agent[]>('swarm.agents', []);
    this.agents = Array.isArray(saved) ? saved : [];
    this.treeProvider.setAgents(this.agents);
  }

  private saveAgents() {
    void this.ctx.workspaceState.update('swarm.agents', this.agents);
    this.treeProvider.setAgents(this.agents);
  }

  private startBridge() {
    if (this.bridge) {
      return;
    }

    if (!fs.existsSync(this.bridgePath)) {
      this.bridgeReady = false;
      return;
    }

    this.bridge = spawn(this.pythonExe, [this.bridgePath, '--persistent'], {
      cwd: this.extRoot,
      shell: false,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });

    this.bridge.stdout?.on('data', (chunk: Buffer) => {
      this.bridgeBuf += chunk.toString('utf8');

      while (true) {
        const idx = this.bridgeBuf.indexOf('<<END>>');
        if (idx === -1) {
          break;
        }

        const reply = this.bridgeBuf.slice(0, idx).trim();
        this.bridgeBuf = this.bridgeBuf.slice(idx + '<<END>>'.length);

        if (this.pending) {
          this.pending(reply || 'Boş yanıt.');
          this.pending = null;
        }

        this.drainQueue();
      }
    });

    this.bridge.stderr?.on('data', (chunk: Buffer) => {
      console.error('[SwarmBridge stderr]', chunk.toString('utf8'));
    });

    this.bridge.on('close', () => {
      this.bridgeReady = false;
      this.bridge = null;
      if (this.pending) {
        this.pending('❌ Bridge kapandı.');
        this.pending = null;
      }
      setTimeout(() => this.startBridge(), 1500);
    });

    this.bridge.on('error', (err) => {
      console.error('[SwarmBridge error]', err);
      this.bridgeReady = false;
      this.bridge = null;
    });

    this.bridgeReady = true;
  }

  private drainQueue() {
    if (!this.bridge || !this.bridgeReady || this.pending || this.queue.length === 0) {
      return;
    }

    const next = this.queue.shift()!;
    this.pending = next.resolve;
    this.bridge.stdin?.write(next.payload + '\n', 'utf8');
  }

  private async sendToBridge(payload: object): Promise<string> {
    if (!this.bridgeReady || !this.bridge) {
      this.startBridge();
      await new Promise((r) => setTimeout(r, 800));
      if (!this.bridgeReady || !this.bridge) {
        return `❌ Python bridge başlatılamadı.\nBeklenen python: ${this.pythonExe}`;
      }
    }

    return new Promise((resolve) => {
      this.queue.push({
        payload: JSON.stringify(payload),
        resolve,
      });
      this.drainQueue();
    });
  }

  openOrFocusPanel(selectAgentId?: string) {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.One);
      if (selectAgentId) {
        this.panel.webview.postMessage({ type: 'selectAgent', agentId: selectAgentId });
      }
      return;
    }

    this.panel = vscode.window.createWebviewPanel('swarmIDE', 'Swarm IDE', vscode.ViewColumn.One, {
      enableScripts: true,
      retainContextWhenHidden: true,
    });

    this.panel.webview.html = this.buildHtml();

    this.panel.webview.onDidReceiveMessage(async (msg: { type: string; [k: string]: unknown }) => {
      if (msg.type === 'ready') {
        this.push({ type: 'agents', data: this.agents });
        if (selectAgentId) {
          this.push({ type: 'selectAgent', agentId: selectAgentId });
        }
        return;
      }

      await this.handle(msg);
    });

    this.panel.onDidDispose(() => {
      this.panel = null;
    });
  }

  private push(data: object) {
    this.panel?.webview.postMessage(data);
  }

  private async handle(msg: { type: string; [k: string]: unknown }) {
    switch (msg.type) {
      case 'addAgent': {
        const name = ((msg.name as string) || '').trim();
        const modelId = ((msg.modelId as string) || DEFAULT_MODEL_ID).trim();

        const agent: Agent = {
          id: Date.now().toString(),
          name: name || `Agent ${this.agents.length + 1}`,
          modelId,
          folderPath: null,
          files: [],
          chat: [],
          status: 'idle',
        };

        this.agents.push(agent);
        this.saveAgents();
        this.push({ type: 'agents', data: this.agents });
        this.push({ type: 'selectAgent', agentId: agent.id });
        break;
      }

      case 'deleteAgent': {
        this.agents = this.agents.filter((a) => a.id !== msg.agentId);
        this.saveAgents();
        this.push({ type: 'agents', data: this.agents });
        break;
      }

      case 'changeModel': {
        const a = this.agents.find((x) => x.id === msg.agentId);
        if (!a) {
          break;
        }
        a.modelId = (msg.modelId as string) || DEFAULT_MODEL_ID;
        this.saveAgents();
        this.push({ type: 'agents', data: this.agents });
        break;
      }

      case 'selectFolder': {
        const uris = await vscode.window.showOpenDialog({
          canSelectFolders: true,
          canSelectFiles: false,
          canSelectMany: false,
          openLabel: 'Klasör Seç',
        });

        if (!uris?.length) {
          break;
        }

        const a = this.agents.find((x) => x.id === msg.agentId);
        if (!a) {
          break;
        }

        a.folderPath = uris[0].fsPath;
        a.files = this.listFiles(a.folderPath);
        this.saveAgents();
        this.push({ type: 'agents', data: this.agents });
        break;
      }

      case 'sendChat': {
        const a = this.agents.find((x) => x.id === msg.agentId);
        const prompt = ((msg.prompt as string) || '').trim();

        if (!a || !prompt || a.status === 'running') {
          break;
        }

        a.chat.push({ role: 'user', content: prompt, timestamp: Date.now() });
        a.status = 'running';
        this.saveAgents();
        this.push({ type: 'agents', data: this.agents });

        void this.runAgent(a.id, prompt);
        break;
      }

      case 'clearChat': {
        const a = this.agents.find((x) => x.id === msg.agentId);
        if (!a) {
          break;
        }
        a.chat = [];
        this.saveAgents();
        this.push({ type: 'agents', data: this.agents });
        break;
      }
    }
  }

  private async runAgent(agentId: string, prompt: string): Promise<void> {
    const a = this.agents.find((x) => x.id === agentId);
    if (!a) {
      return;
    }

    try {
      const reply = await this.sendToBridge({
        agentId,
        folderPath: a.folderPath ?? '',
        filePath: a.folderPath ?? '',
        fileName: a.folderPath ? path.basename(a.folderPath) : 'workspace',
        fileContent: (a.files ?? []).slice(0, 80).join('\n'),
        selectedText: '',
        prompt,
        modelId: a.modelId,
        skillId: 'none',
        history: a.chat.slice(-10).map((m) => ({
          role: m.role === 'user' ? 'user' : 'assistant',
          content: m.content,
        })),
      });

      const cur = this.agents.find((x) => x.id === agentId);
      if (!cur) {
        return;
      }

      cur.chat.push({
        role: 'agent',
        content: reply,
        timestamp: Date.now(),
      });
      cur.status = 'idle';

      if (cur.folderPath) {
        cur.files = this.listFiles(cur.folderPath);
      }
    } catch (err) {
      const cur = this.agents.find((x) => x.id === agentId);
      if (!cur) {
        return;
      }

      cur.chat.push({
        role: 'agent',
        content: '❌ Hata: ' + (err instanceof Error ? err.message : String(err)),
        timestamp: Date.now(),
      });
      cur.status = 'error';
    }

    this.saveAgents();
    this.push({ type: 'agents', data: this.agents });
  }

  private listFiles(folderPath: string, depth = 0): string[] {
    if (depth > 2) {
      return [];
    }

    const results: string[] = [];
    const SKIP = new Set([
      '.git',
      '__pycache__',
      'node_modules',
      '.venv',
      'dist',
      '.idea',
      '.next',
      'build',
      'coverage',
    ]);

    try {
      for (const e of fs.readdirSync(folderPath, { withFileTypes: true })) {
        if (SKIP.has(e.name)) {
          continue;
        }

        const full = path.join(folderPath, e.name);

        if (e.isDirectory()) {
          results.push(...this.listFiles(full, depth + 1));
        } else {
          results.push(full);
        }
      }
    } catch {
      // ignore
    }

    return results.slice(0, 150);
  }

  private buildHtml(): string {
  const initData = JSON.stringify(this.agents).replace(/<\/script>/gi, '<\\/script>');
  const modelOptions = getAvailableModels()
    .map((m) => `<option value="${this.escapeHtml(m.id)}">${this.escapeHtml(m.label)}</option>`)
    .join('');
  const modelData = JSON.stringify(getAvailableModels()).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{
  font-family:var(--vscode-font-family);
  font-size:13px;
  color:var(--vscode-foreground);
  background:var(--vscode-editor-background);
  height:100vh;
  display:flex;
  flex-direction:column;
  overflow:hidden
}
.topbar{
  display:flex;
  align-items:center;
  gap:10px;
  padding:10px 14px;
  background:var(--vscode-titleBar-activeBackground);
  border-bottom:1px solid var(--vscode-panel-border);
  flex-shrink:0
}
.brand{
  display:flex;
  flex-direction:column;
  gap:2px;
  flex:1;
  min-width:0
}
.brand-title{
  font-size:14px;
  font-weight:700
}
.brand-sub{
  font-size:11px;
  color:var(--vscode-descriptionForeground)
}
.toolbar{
  display:flex;
  align-items:center;
  gap:8px
}
.btn{
  background:var(--vscode-button-background);
  color:var(--vscode-button-foreground);
  border:none;
  padding:6px 12px;
  border-radius:8px;
  cursor:pointer;
  font-size:12px
}
.btn:hover{filter:brightness(1.06)}
.btn:disabled{opacity:.5;cursor:not-allowed}
.btn-sm{padding:5px 10px;font-size:11px}
.btn-ghost{
  background:transparent;
  border:1px solid var(--vscode-panel-border);
  color:var(--vscode-foreground)
}
.main{
  display:flex;
  flex:1;
  overflow:hidden
}
.sidebar{
  width:260px;
  flex-shrink:0;
  border-right:1px solid var(--vscode-panel-border);
  display:flex;
  flex-direction:column;
  background:var(--vscode-sideBar-background)
}
.sb-hd{
  padding:10px 12px;
  font-size:11px;
  font-weight:700;
  text-transform:uppercase;
  color:var(--vscode-descriptionForeground);
  border-bottom:1px solid var(--vscode-panel-border);
  display:flex;
  align-items:center;
  justify-content:space-between
}
.agent-list{
  overflow-y:auto;
  flex:1;
  padding:10px
}
.ai{
  display:flex;
  align-items:flex-start;
  gap:10px;
  padding:10px;
  cursor:pointer;
  border:1px solid transparent;
  border-radius:12px;
  margin-bottom:8px;
  background:transparent
}
.ai:hover{
  background:var(--vscode-list-hoverBackground)
}
.ai.sel{
  background:var(--vscode-list-activeSelectionBackground);
  color:var(--vscode-list-activeSelectionForeground);
  border-color:var(--vscode-focusBorder)
}
.dot{
  width:8px;
  height:8px;
  border-radius:50%;
  flex-shrink:0;
  margin-top:6px
}
.idle{background:#666}
.running{background:#4ec9b0}
.error{background:#f44}
.ai-info{
  flex:1;
  min-width:0
}
.ai-name{
  font-size:12px;
  font-weight:600;
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap
}
.ai-sub{
  font-size:10px;
  opacity:.75;
  margin-top:3px
}
.ai-meta{
  display:flex;
  gap:6px;
  flex-wrap:wrap;
  margin-top:6px
}
.tag{
  font-size:10px;
  padding:2px 6px;
  border-radius:999px;
  border:1px solid var(--vscode-panel-border);
  color:var(--vscode-descriptionForeground)
}
.del{
  display:none;
  background:none;
  border:none;
  color:var(--vscode-errorForeground);
  cursor:pointer;
  font-size:14px;
  padding:0 2px
}
.ai:hover .del{display:block}

.content{
  flex:1;
  display:flex;
  overflow:auto;
  gap:12px;
  padding:12px
}
.panel{
  flex:1 1 0;
  min-width:0;
  display:flex;
  flex-direction:column;
  border:1px solid var(--vscode-panel-border);
  border-radius:14px;
  overflow:hidden;
  background:var(--vscode-editor-background)
}
.ph{
  display:flex;
  align-items:center;
  gap:8px;
  padding:10px 12px;
  border-bottom:1px solid var(--vscode-panel-border);
  flex-shrink:0;
  background:var(--vscode-editorStickyScroll-background, var(--vscode-editor-background))
}
.ph-title-wrap{
  display:flex;
  flex-direction:column;
  min-width:0;
  flex:1
}
.ph-title{
  font-size:13px;
  font-weight:700;
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap
}
.ph-sub{
  font-size:10px;
  color:var(--vscode-descriptionForeground);
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap
}
.status-pill{
  font-size:10px;
  padding:2px 8px;
  border-radius:999px;
  border:1px solid var(--vscode-panel-border);
  text-transform:uppercase
}
.pb{
  display:flex;
  flex:1;
  min-height:0;
  overflow:hidden
}
.ftree{
  width:220px;
  flex-shrink:0;
  border-right:1px solid var(--vscode-panel-border);
  display:flex;
  flex-direction:column;
  overflow:hidden;
  background:var(--vscode-sideBar-background)
}
.ftree.hidden{
  display:none
}
.fhd{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:6px;
  padding:8px 10px;
  border-bottom:1px solid var(--vscode-panel-border);
  flex-shrink:0;
  font-size:11px;
  color:var(--vscode-descriptionForeground)
}
.fscroll{
  overflow-y:auto;
  flex:1;
  padding:6px
}
.fi{
  display:flex;
  align-items:center;
  gap:6px;
  padding:6px 8px;
  font-size:11px;
  border-radius:8px;
  white-space:nowrap;
  overflow:hidden;
  text-overflow:ellipsis
}
.fi:hover{
  background:var(--vscode-list-hoverBackground)
}
.fdir{
  cursor:pointer;
  color:var(--vscode-symbolIcon-folderForeground,#dcb67a);
  font-weight:600
}
.file-icon{
  opacity:.7;
  flex-shrink:0
}

.chat{
  flex:1;
  display:flex;
  flex-direction:column;
  min-width:0;
  overflow:hidden
}
.msgs{
  flex:1;
  overflow-y:auto;
  padding:14px;
  display:flex;
  flex-direction:column;
  gap:10px;
  background:linear-gradient(to bottom, transparent, transparent)
}
.msg{
  max-width:88%;
  padding:10px 12px;
  border-radius:14px;
  font-size:12px;
  line-height:1.55;
  word-break:break-word
}
.mu{
  align-self:flex-end;
  background:var(--vscode-button-background);
  color:var(--vscode-button-foreground)
}
.ma{
  align-self:flex-start;
  background:var(--vscode-editor-inactiveSelectionBackground);
  border:1px solid var(--vscode-panel-border);
  white-space:pre-wrap
}
.msg-head{
  font-size:10px;
  opacity:.65;
  margin-bottom:5px
}
.msg pre{
  background:var(--vscode-textBlockQuote-background);
  padding:8px;
  border-radius:8px;
  overflow-x:auto;
  font-size:11px;
  margin:6px 0;
  font-family:monospace
}
.msg code{
  background:var(--vscode-textBlockQuote-background);
  padding:1px 4px;
  border-radius:4px;
  font-family:monospace
}
.empty-chat{
  margin:auto;
  text-align:center;
  color:var(--vscode-descriptionForeground);
  font-size:12px;
  max-width:260px
}
.ir{
  display:flex;
  gap:8px;
  padding:10px 12px;
  border-top:1px solid var(--vscode-panel-border);
  flex-shrink:0;
  background:var(--vscode-editorStickyScroll-background, var(--vscode-editor-background))
}
textarea{
  flex:1;
  background:var(--vscode-input-background);
  color:var(--vscode-input-foreground);
  border:1px solid var(--vscode-input-border);
  border-radius:10px;
  padding:10px 12px;
  font-size:12px;
  resize:none;
  height:58px;
  font-family:inherit
}
select{
  background:var(--vscode-dropdown-background);
  color:var(--vscode-dropdown-foreground);
  border:1px solid var(--vscode-dropdown-border);
  padding:5px 8px;
  border-radius:8px;
  font-size:11px;
  max-width:170px
}
.empty{
  display:flex;
  flex:1;
  align-items:center;
  justify-content:center;
  flex-direction:column;
  gap:10px;
  color:var(--vscode-descriptionForeground);
  border:1px dashed var(--vscode-panel-border);
  border-radius:14px;
  margin:12px
}
.mbg{
  display:none;
  position:fixed;
  inset:0;
  background:rgba(0,0,0,.55);
  z-index:99;
  align-items:center;
  justify-content:center
}
.mbg.open{display:flex}
.modal{
  background:var(--vscode-editor-background);
  border:1px solid var(--vscode-panel-border);
  border-radius:14px;
  padding:20px;
  width:340px;
  display:flex;
  flex-direction:column;
  gap:12px
}
.modal h3{
  font-size:14px;
  font-weight:700
}
.mbtns{
  display:flex;
  justify-content:flex-end;
  gap:8px
}
input[type=text]{
  background:var(--vscode-input-background);
  color:var(--vscode-input-foreground);
  border:1px solid var(--vscode-input-border);
  border-radius:10px;
  padding:9px 10px;
  font-size:12px;
  width:100%
}
.muted{opacity:.65}

@media (max-width: 1100px){
  .sidebar{width:230px}
  .ftree{width:180px}
}
</style>
</head>
<body>
<div class="topbar">
  <div class="brand">
    <div class="brand-title">⚡ Swarm IDE</div>
    <div class="brand-sub">Çoklu agent çalışma alanı</div>
  </div>
  <div class="toolbar">
    <button class="btn btn-ghost btn-sm" id="splitBtn" onclick="toggleSplit()">✢ Split</button>
    <button class="btn btn-sm" onclick="showModal()">+ Yeni Agent</button>
  </div>
</div>

<div class="main">
  <div class="sidebar">
    <div class="sb-hd">
      <span>Agents</span>
      <span id="cnt" class="muted"></span>
    </div>
    <div class="agent-list" id="agList"></div>
  </div>
  <div class="content" id="content"></div>
</div>

<div class="mbg" id="modal">
  <div class="modal">
    <h3>Yeni Agent Ekle</h3>
    <input type="text" id="mName" placeholder="Agent adı (örn: Backend, Reviewer)" />
    <select id="mModel">${modelOptions}</select>
    <div class="mbtns">
      <button class="btn btn-ghost btn-sm" onclick="hideModal()">İptal</button>
      <button class="btn btn-sm" onclick="addAgent()">Ekle</button>
    </div>
  </div>
</div>

<script>
var vsc = acquireVsCodeApi();
var A = ${initData};
var MODELS = ${modelData};
var pid = A.length ? A[0].id : null;
var sid = null;
var splitMode = false;
var filePanels = {};

window.addEventListener('message', function(event) {
  var d = event.data;
  if (d.type === 'agents') {
    A = Array.isArray(d.data) ? d.data : [];
    if (!pid && A.length) pid = A[0].id;
    if (pid && !A.some(function(x){ return x.id === pid; })) pid = A.length ? A[0].id : null;
    if (sid && !A.some(function(x){ return x.id === sid; })) sid = null;
    render();
  }
  if (d.type === 'selectAgent') {
    pid = d.agentId;
    render();
  }
});

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function shortModel(modelId) {
  var m = MODELS.find(function(x){ return x.id === modelId; });
  if (!m) return modelId;
  return m.label
    .replace('Gemini 2.5 ', '')
    .replace(' — ', ' · ')
    .replace('API', 'API')
    .replace('CLI', 'CLI');
}

function fileNameOf(fp) {
  if (!fp) return '';
  var parts = String(fp).replace(/\\\\/g, '/').split('/');
  return parts[parts.length - 1] || fp;
}

function folderNameOf(fp) {
  if (!fp) return 'Klasör yok';
  var parts = String(fp).replace(/\\\\/g, '/').split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : fp;
}

function statusLabel(status) {
  if (status === 'running') return 'çalışıyor';
  if (status === 'error') return 'hata';
  return 'hazır';
}

function isFilesOpen(agentId) {
  if (typeof filePanels[agentId] === 'boolean') return filePanels[agentId];
  return !splitMode;
}

function render() {
  renderSidebar();
  renderContent();

  var splitBtn = document.getElementById('splitBtn');
  if (splitBtn) {
    splitBtn.disabled = A.length < 2;
    splitBtn.innerHTML = splitMode ? '✦ Bölmeyi Kapat' : '✢ Split';
  }
}

function renderSidebar() {
  var el = document.getElementById('agList');
  var cnt = document.getElementById('cnt');
  if (cnt) cnt.textContent = A.length ? '(' + A.length + ')' : '';
  if (!el) return;

  if (!A.length) {
    el.innerHTML = '<div class="empty"><div style="font-size:30px">🤖</div><div>Henüz agent yok</div><button class="btn" onclick="showModal()">İlk agentı ekle</button></div>';
    return;
  }

  el.innerHTML = A.map(function(a) {
    var sel = (a.id === pid || a.id === sid) ? ' sel' : '';
    return ''
      + '<div class="ai' + sel + '" onclick="pick(\\'' + esc(a.id) + '\\')">'
      +   '<div class="dot ' + esc(a.status) + '"></div>'
      +   '<div class="ai-info">'
      +     '<div class="ai-name">' + esc(a.name) + '</div>'
      +     '<div class="ai-sub">' + esc(folderNameOf(a.folderPath)) + '</div>'
      +     '<div class="ai-meta">'
      +       '<span class="tag">' + esc(statusLabel(a.status)) + '</span>'
      +       '<span class="tag">' + esc(shortModel(a.modelId)) + '</span>'
      +     '</div>'
      +   '</div>'
      +   '<button class="del" onclick="delAgent(event, \\''
      +   esc(a.id) + '\\')">×</button>'
      + '</div>';
  }).join('');
}

function currentAgents() {
  var primary = A.find(function(x) { return x.id === pid; }) || null;
  var secondary = splitMode ? (A.find(function(x) { return x.id === sid; }) || null) : null;
  return { primary: primary, secondary: secondary };
}

function renderContent() {
  var root = document.getElementById('content');
  if (!root) return;

  var cur = currentAgents();

  if (!cur.primary) {
    root.innerHTML = ''
      + '<div class="empty">'
      + '<div style="font-size:40px">⚡</div>'
      + '<div>Agent seçin veya yeni bir agent ekleyin</div>'
      + '<button class="btn" onclick="showModal()">+ Yeni Agent</button>'
      + '</div>';
    return;
  }

  var html = buildPanel(cur.primary, 'primary');

  if (splitMode && cur.secondary && cur.secondary.id !== cur.primary.id) {
    html += buildPanel(cur.secondary, 'secondary');
  }

  root.innerHTML = html;

  [cur.primary, cur.secondary].forEach(function(agent) {
    if (!agent) return;
    var msgs = document.getElementById('msgs-' + agent.id);
    if (msgs) msgs.scrollTop = msgs.scrollHeight;
  });
}

function buildPanel(agent, role) {
  var msgs = (agent.chat || []).length
    ? (agent.chat || []).map(function(m) {
        var cls = m.role === 'user' ? 'mu' : 'ma';
        var author = m.role === 'user' ? 'Sen' : agent.name;
        return '<div class="msg ' + cls + '">'
          + '<div class="msg-head">' + esc(author) + '</div>'
          + fmt(m.content)
          + '</div>';
      }).join('')
    : '<div class="empty-chat">'
      + '<div style="font-size:26px;margin-bottom:8px">💬</div>'
      + '<div><b>' + esc(agent.name) + '</b> hazır.</div>'
      + '<div style="margin-top:6px">' + (agent.folderPath ? 'Mesaj göndererek başlayabilirsin.' : 'Önce bir klasör seçmek iyi olur.') + '</div>'
      + '</div>';

  var filesOpen = isFilesOpen(agent.id);
  var fileList = (agent.files || []).length
    ? buildFileTree(agent)
    : '<div class="ftree' + (filesOpen ? '' : ' hidden') + '" id="files-' + esc(agent.id) + '">'
      +   '<div class="fhd"><span>Dosyalar</span><span class="muted">0</span></div>'
      +   '<div class="fscroll"><div class="fi muted">' + (agent.folderPath ? 'Dosya bulunamadı' : 'Klasör seçilmedi') + '</div></div>'
      + '</div>';

  var disabled = agent.status === 'running' ? 'disabled' : '';
  var modelOpts = MODELS.map(function(m) {
    return '<option value="' + esc(m.id) + '"' + (m.id === agent.modelId ? ' selected' : '') + '>' + esc(m.label) + '</option>';
  }).join('');

  return ''
    + '<div class="panel">'
    +   '<div class="ph">'
    +     '<div class="dot ' + esc(agent.status) + '"></div>'
    +     '<div class="ph-title-wrap">'
    +       '<div class="ph-title">' + esc(agent.name) + '</div>'
    +       '<div class="ph-sub">' + esc(folderNameOf(agent.folderPath)) + '</div>'
    +     '</div>'
    +     '<span class="status-pill">' + esc(statusLabel(agent.status)) + '</span>'
    +     '<button class="btn btn-ghost btn-sm" onclick="toggleFiles(\\'' + esc(agent.id) + '\\')">' + (filesOpen ? 'Dosyaları Gizle' : 'Dosyaları Göster') + '</button>'
    +     '<button class="btn btn-ghost btn-sm" onclick="selFolder(\\'' + esc(agent.id) + '\\')">📁 Klasör</button>'
    +     '<select onchange="chModel(\\'' + esc(agent.id) + '\\', this.value)">' + modelOpts + '</select>'
    +     '<button class="btn btn-ghost btn-sm" onclick="clrChat(\\'' + esc(agent.id) + '\\')">Temizle</button>'
    +   '</div>'
    +   '<div class="pb">'
    +     fileList
    +     '<div class="chat">'
    +       '<div class="msgs" id="msgs-' + esc(agent.id) + '">' + msgs + '</div>'
    +       '<div class="ir">'
    +         '<textarea id="inp-' + esc(agent.id) + '" placeholder="Mesajını yaz... (Enter gönderir, Shift+Enter alt satır açar)" onkeydown="handleComposer(event, \\''
    +         esc(agent.id) + '\\')" ' + disabled + '></textarea>'
    +         '<button class="btn" ' + disabled + ' onclick="sendMsg(\\'' + esc(agent.id) + '\\')">' + (agent.status === 'running' ? 'Çalışıyor...' : 'Gönder') + '</button>'
    +       '</div>'
    +     '</div>'
    +   '</div>'
    + '</div>';
}

function buildFileTree(a) {
  var open = isFilesOpen(a.id);
  var fname = folderNameOf(a.folderPath);
  var hd = '<div class="fhd">'
    + '<span title="' + esc(a.folderPath || '') + '">' + esc(fname) + '</span>'
    + '<span class="muted">' + ((a.files || []).length) + '</span>'
    + '</div>';

  if (!a.folderPath) {
    return '<div class="ftree' + (open ? '' : ' hidden') + '" id="files-' + esc(a.id) + '">'
      + hd
      + '<div class="fscroll"><div class="fi muted">Klasör seçilmedi</div></div></div>';
  }

  return '<div class="ftree' + (open ? '' : ' hidden') + '" id="files-' + esc(a.id) + '">'
    + hd
    + '<div class="fscroll">' + buildTree(a.files || [], a.folderPath, a.id, 0) + '</div>'
    + '</div>';
}

function buildTree(files, base, aid, depth) {
  var dirs = {}, rootFs = [];
  var norm = base.replace(/\\\\/g, '/').replace(/\\/$/, '');

  files.forEach(function(fp) {
    var rel = fp.replace(/\\\\/g, '/').replace(norm + '/', '').replace(/^\\/+/, '');
    var parts = rel.split('/');
    if (parts.length === 1) {
      rootFs.push({ name: parts[0], path: fp });
    } else {
      if (!dirs[parts[0]]) dirs[parts[0]] = [];
      dirs[parts[0]].push(fp);
    }
  });

  var html = '';
  var pad = (depth * 12 + 6) + 'px';

  Object.keys(dirs).sort().forEach(function(d) {
    var key = (aid + '_' + depth + '_' + d).replace(/[^a-z0-9_]/gi, '_');
    var open = !splitMode;
    html += '<div class="fi fdir" style="padding-left:' + pad + '" onclick="togDir(\\'' + key + '\\')">📁 ' + esc(d) + '</div>';
    html += '<div id="dir-' + key + '" style="display:' + (open ? 'block' : 'none') + '">';
    html += buildTree(dirs[d], norm + '/' + d, aid, depth + 1);
    html += '</div>';
  });

  rootFs.sort(function(a, b){ return a.name.localeCompare(b.name); }).forEach(function(f) {
    html += '<div class="fi" style="padding-left:' + pad + '" title="' + esc(f.path) + '">'
      + '<span class="file-icon">📄</span>'
      + '<span>' + esc(fileNameOf(f.name)) + '</span>'
      + '</div>';
  });

  return html || '<div class="fi muted" style="padding-left:' + pad + '">Boş</div>';
}

function fmt(text) {
  var s = esc(text || '');
  s = s.replace(/\`\`\`([\\s\\S]*?)\`\`\`/g, '<pre><code>$1</code></pre>');
  s = s.replace(/\`([^\\n]+?)\`/g, '<code>$1</code>');
  s = s.replace(/\\n/g, '<br>');
  return s;
}

function handleComposer(event, id) {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    sendMsg(id);
  }
}

function pick(id) {
  if (!splitMode) {
    pid = id;
    sid = null;
    render();
    return;
  }
  if (id === pid) {
    render();
    return;
  }
  sid = id;
  render();
}

function delAgent(ev, id) {
  if (ev) ev.stopPropagation();
  if (pid === id) pid = null;
  if (sid === id) sid = null;
  vsc.postMessage({ type: 'deleteAgent', agentId: id });
}

function selFolder(id) {
  vsc.postMessage({ type: 'selectFolder', agentId: id });
}

function chModel(id, val) {
  vsc.postMessage({ type: 'changeModel', agentId: id, modelId: val });
}

function clrChat(id) {
  vsc.postMessage({ type: 'clearChat', agentId: id });
}

function sendMsg(id) {
  var input = document.getElementById('inp-' + id);
  if (!input) return;
  var text = input.value.trim();
  if (!text) return;
  vsc.postMessage({ type: 'sendChat', agentId: id, prompt: text });
  input.value = '';
}

function toggleFiles(id) {
  filePanels[id] = !isFilesOpen(id);
  render();
}

function toggleSplit() {
  splitMode = !splitMode;

  if (splitMode) {
    var others = A.filter(function(a) { return a.id !== pid; });
    sid = others.length ? others[0].id : null;
    A.forEach(function(a){
      if (typeof filePanels[a.id] !== 'boolean') filePanels[a.id] = false;
    });
  } else {
    sid = null;
  }

  render();
}

function togDir(key) {
  var el = document.getElementById('dir-' + key);
  if (!el) return;
  el.style.display = el.style.display === 'none' ? 'block' : 'none';
}

function showModal() {
  var modal = document.getElementById('modal');
  if (modal) modal.classList.add('open');
  var nameInput = document.getElementById('mName');
  if (nameInput) nameInput.focus();
}

function hideModal() {
  var modal = document.getElementById('modal');
  if (modal) modal.classList.remove('open');
}

function addAgent() {
  var nameEl = document.getElementById('mName');
  var modelEl = document.getElementById('mModel');
  if (!nameEl || !modelEl) return;

  var name = nameEl.value.trim();
  var modelId = modelEl.value;

  vsc.postMessage({
    type: 'addAgent',
    name: name,
    modelId: modelId
  });

  nameEl.value = '';
  hideModal();
}

window.addEventListener('load', function() {
  var nameEl = document.getElementById('mName');
  if (nameEl) {
    nameEl.addEventListener('keydown', function(e) {
      if (e.key === 'Enter') addAgent();
    });
  }

  document.addEventListener('keydown', function(e) {
    if (e.key === 'Escape') hideModal();
  });

  vsc.postMessage({ type: 'ready' });
  render();
});
</script>
</body>
</html>`;
}

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
}
