import * as vscode from 'vscode';
import { AgentSessionManager } from './AgentSessionManager';
import { ChatBackend } from './ChatBackend';
import { HIVE_MODELS, getModelById } from './ModelRegistry';

// ─── Skill tanımları ────────────────────────────────────────────────────────
const HIVE_SKILLS = [
  { id: 'none',      label: 'Genel Asistan',     emoji: '💬' },
  { id: 'refactor',  label: 'Kodu Yeniden Yaz',  emoji: '♻️' },
  { id: 'review',    label: 'Kod İnceleme',       emoji: '🔍' },
  { id: 'debug',     label: 'Hata Ayıklama',      emoji: '🐛' },
  { id: 'test',      label: 'Test Üret',          emoji: '🧪' },
  { id: 'architect', label: 'Mimari Analiz',      emoji: '🏗️' },
  { id: 'optimize',  label: 'Performans',         emoji: '⚡' },
] as const;

type SkillId = typeof HIVE_SKILLS[number]['id'];

export class ChatPanelProvider {
  private panels = new Map<string, vscode.WebviewPanel>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly sessions: AgentSessionManager,
    private readonly backend: ChatBackend,
    private readonly onSessionsChanged: () => void
  ) {}

  private async getFileContext(filePath: string): Promise<{
    fileContent: string;
    selectedText: string;
  }> {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    const fileContent = doc.getText();

    return {
      fileContent,
      selectedText: ''
    };
  }

  public openForFile(filePath: string, fileName: string): void {
    const existing = this.panels.get(filePath);
    if (existing) {
      existing.reveal(vscode.ViewColumn.Beside);
      this.render(existing, filePath, fileName);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'hiveChat',
      `Swarm IDE · ${fileName}`,
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true
      }
    );

    this.panels.set(filePath, panel);

    panel.onDidDispose(() => {
      this.panels.delete(filePath);
    });

    panel.webview.onDidReceiveMessage(async (message) => {
      // ── Model değişikliği ──────────────────────────────────────────────
      if (message.type === 'changeModel') {
        const modelId = String(message.value ?? '').trim();
        if (modelId) {
          this.sessions.setModel(filePath, modelId);
          this.render(panel, filePath, fileName);
          this.onSessionsChanged();
        }
        return;
      }

      // ── Konuşmayı temizle ─────────────────────────────────────────────
      if (message.type === 'clearChat') {
        const confirm = await vscode.window.showWarningMessage(
          `"${fileName}" konuşma geçmişi silinecek. Emin misin?`,
          'Evet, Sil',
          'İptal'
        );
        if (confirm === 'Evet, Sil') {
          this.sessions.clearSession(filePath);
          this.sessions.getOrCreateSession(filePath);
          this.render(panel, filePath, fileName);
          this.onSessionsChanged();
        }
        return;
      }

      // ── Skill değişikliği ─────────────────────────────────────────────
      if (message.type === 'changeSkill') {
        const skillId = String(message.value ?? 'none').trim();
        this.sessions.setSkill(filePath, skillId);
        this.render(panel, filePath, fileName);
        this.onSessionsChanged();
        return;
      }

      // ── Mesaj gönderimi ───────────────────────────────────────────────
      if (message.type !== 'sendPrompt') {
        return;
      }

      const prompt = String(message.value ?? '').trim();
      if (!prompt) {
        return;
      }

      const sessionBefore = this.sessions.getOrCreateSession(filePath);

      this.sessions.addUserMessage(filePath, prompt);
      this.sessions.updateStatus(filePath, 'running');
      this.render(panel, filePath, fileName);
      this.onSessionsChanged();

      try {
        const { fileContent, selectedText } = await this.getFileContext(filePath);

        const answer = await this.backend.send({
          filePath,
          fileName,
          prompt,
          modelId: sessionBefore.modelId,
          skillId: sessionBefore.skillId ?? 'none',   // ← skill bridge'e iletiliyor
          fileContent,
          selectedText,
          history: sessionBefore.messages.slice(-8).map((m) => ({
            role: m.role,
            content: m.content
          }))
        });

        this.sessions.addAssistantMessage(filePath, answer);
        this.sessions.updateStatus(filePath, 'idle');
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Unknown backend error';
        this.sessions.addAssistantMessage(filePath, `Error: ${msg}`);
        this.sessions.updateStatus(filePath, 'error');
      }

      this.render(panel, filePath, fileName);
      this.onSessionsChanged();
    });

    this.render(panel, filePath, fileName);
  }

  private render(panel: vscode.WebviewPanel, filePath: string, fileName: string): void {
    const session = this.sessions.getOrCreateSession(filePath);
    const currentModel = getModelById(session.modelId);
    const currentSkillId = session.skillId ?? 'none';

    // ── Model <option> listesi ─────────────────────────────────────────────
    const modelOptions = HIVE_MODELS.map((model) => {
      const selected = model.id === session.modelId ? 'selected' : '';
      const disabled = model.status === 'coming_soon' ? 'disabled' : '';
      const label = model.status === 'coming_soon'
        ? `${model.label} (yakında)`
        : model.label;
      return `<option value="${this.escapeHtml(model.id)}" ${selected} ${disabled}>${this.escapeHtml(label)}</option>`;
    }).join('');

    // ── Skill buton listesi ────────────────────────────────────────────────
    const skillButtons = HIVE_SKILLS.map((skill) => {
      const active = skill.id === currentSkillId ? 'active' : '';
      return `<button class="skill-btn ${active}" data-skill="${this.escapeHtml(skill.id)}">${skill.emoji} ${this.escapeHtml(skill.label)}</button>`;
    }).join('');

    // ── Mesajlar ──────────────────────────────────────────────────────────
    const messagesHtml = session.messages
      .map((msg) => {
        const cls = msg.role === 'user' ? 'user' : 'assistant';
        return `
          <div class="msg ${cls}">
            <div class="role">${msg.role === 'user' ? 'You' : 'Swarm'}</div>
            <div class="content">${this.escapeHtml(msg.content)}</div>
          </div>
        `;
      })
      .join('');

    panel.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Hive Chat</title>
<style>
  body {
    font-family: var(--vscode-font-family);
    background: var(--vscode-editor-background);
    color: var(--vscode-foreground);
    margin: 0;
    padding: 0;
  }
  .header {
    padding: 14px 16px;
    border-bottom: 1px solid var(--vscode-panel-border);
    position: sticky;
    top: 0;
    background: var(--vscode-editor-background);
    z-index: 10;
  }
  .title { font-size: 15px; font-weight: 600; }
  .subtitle { font-size: 12px; opacity: 0.8; margin-top: 4px; }
  .modelbar {
    margin-top: 10px;
    display: flex;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
  }
  select {
    background: var(--vscode-dropdown-background);
    color: var(--vscode-dropdown-foreground);
    border: 1px solid var(--vscode-dropdown-border);
    padding: 6px 8px;
    border-radius: 6px;
    font-size: 13px;
  }

  /* ── Skill bar ── */
  .skillbar {
    margin-top: 10px;
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
    align-items: center;
  }
  .skillbar-label {
    font-size: 11px;
    opacity: 0.7;
    margin-right: 2px;
    white-space: nowrap;
  }
  .skill-btn {
    background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.15));
    color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
    border: 1px solid var(--vscode-panel-border);
    border-radius: 20px;
    padding: 4px 10px;
    font-size: 12px;
    cursor: pointer;
    transition: background 0.15s, border-color 0.15s;
    white-space: nowrap;
  }
  .skill-btn:hover {
    background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,0.25));
  }
  .skill-btn.active {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
    border-color: var(--vscode-button-background);
    font-weight: 600;
  }

  .messages {
    padding: 16px;
    padding-bottom: 160px;
  }
  .msg {
    border: 1px solid var(--vscode-panel-border);
    border-radius: 10px;
    padding: 10px 12px;
    margin-bottom: 12px;
  }
  .msg.user { background: rgba(100,149,237,0.08); }
  .msg.assistant { background: rgba(60,179,113,0.08); }
  .role { font-size: 12px; font-weight: 700; margin-bottom: 6px; opacity: 0.9; }
  .content { white-space: pre-wrap; line-height: 1.45; }
  .composer {
    position: fixed;
    bottom: 0; left: 0; right: 0;
    border-top: 1px solid var(--vscode-panel-border);
    background: var(--vscode-editor-background);
    padding: 12px;
  }
  textarea {
    width: 100%;
    height: 72px;
    resize: vertical;
    box-sizing: border-box;
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border);
    border-radius: 8px;
    padding: 10px;
    font-family: var(--vscode-font-family);
    font-size: 13px;
  }
  .composer-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
  }
  .active-skill-badge {
    font-size: 11px;
    opacity: 0.75;
    flex: 1;
  }
  button#clearBtn {
    border: none;
    border-radius: 8px;
    padding: 8px 10px;
    cursor: pointer;
    background: transparent;
    color: var(--vscode-foreground);
    font-size: 15px;
    opacity: 0.6;
    transition: opacity 0.15s;
  }
  button#clearBtn:hover { opacity: 1; }
  button#sendBtn {
    border: none;
    border-radius: 8px;
    padding: 8px 14px;
    cursor: pointer;
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
    font-size: 13px;
  }
  button#sendBtn:hover {
    background: var(--vscode-button-hoverBackground);
  }
  .empty { opacity: 0.75; font-style: italic; }
</style>
</head>
<body>
  <div class="header">
    <div class="title">Swarm IDE · ${this.escapeHtml(fileName)}</div>
    <div class="subtitle">Status: ${this.escapeHtml(session.status)}</div>

    <div class="modelbar">
      <label for="modelSelect">Model:</label>
      <select id="modelSelect">${modelOptions}</select>
      <span style="font-size:12px; opacity:0.8">${this.escapeHtml(currentModel?.description ?? '')}</span>
    </div>

    <div class="skillbar">
      <span class="skillbar-label">Skill:</span>
      ${skillButtons}
    </div>
  </div>

  <div class="messages">
    ${
      session.messages.length > 0
        ? messagesHtml
        : `<div class="empty">Bu dosya için henüz konuşma yok.</div>`
    }
  </div>

  <div class="composer">
    <textarea id="prompt" placeholder="Bu dosya hakkında bir şey sor..."></textarea>
    <div class="composer-actions">
      <span class="active-skill-badge" id="activeBadge"></span>
      <button id="clearBtn" title="Konuşmayı temizle">🗑️</button>
      <button id="sendBtn">Send</button>
    </div>
  </div>

<script>
  const vscode = acquireVsCodeApi();
  const promptEl = document.getElementById('prompt');
  const sendBtn = document.getElementById('sendBtn');
  const modelSelect = document.getElementById('modelSelect');
  const activeBadge = document.getElementById('activeBadge');

  // Model değişikliği
  modelSelect.addEventListener('change', () => {
    vscode.postMessage({ type: 'changeModel', value: modelSelect.value });
  });

  // Skill değişikliği
  let currentSkill = '${this.escapeHtml(currentSkillId)}';
  updateBadge();

  document.querySelectorAll('.skill-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      currentSkill = btn.dataset.skill;
      document.querySelectorAll('.skill-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      updateBadge();
      vscode.postMessage({ type: 'changeSkill', value: currentSkill });
    });
  });

  function updateBadge() {
    if (currentSkill && currentSkill !== 'none') {
      const labels = ${JSON.stringify(
        Object.fromEntries(HIVE_SKILLS.map(s => [s.id, `${s.emoji} ${s.label} aktif`]))
      )};
      activeBadge.textContent = labels[currentSkill] ?? '';
    } else {
      activeBadge.textContent = '';
    }
  }

  // Mesaj gönderimi
  function sendPrompt() {
    const value = promptEl.value.trim();
    if (!value) return;
    vscode.postMessage({ type: 'sendPrompt', value });
    promptEl.value = '';
  }

  document.getElementById('clearBtn').addEventListener('click', () => {
    vscode.postMessage({ type: 'clearChat' });
  });

  sendBtn.addEventListener('click', sendPrompt);
  promptEl.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      sendPrompt();
    }
  });

  // Mesajları en alta kaydır
  window.scrollTo(0, document.body.scrollHeight);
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