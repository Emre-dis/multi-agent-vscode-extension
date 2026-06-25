import { DEFAULT_MODEL_ID } from './ModelRegistry';

export type SessionStatus = 'idle' | 'running' | 'error';

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
}

export interface AgentSession {
  id: string;
  filePath: string;
  fileName: string;
  status: SessionStatus;
  lastPrompt: string;
  messages: ChatMessage[];
  createdAt: number;
  modelId: string;
  skillId: string; // "none" | "refactor" | "review" | "debug" | "test" | "architect" | "optimize"
}

export class AgentSessionManager {
  private sessions = new Map<string, AgentSession>();

  public load(raw: AgentSession[]): void {
    this.sessions.clear();
    for (const session of raw) {
      // Eski session'larda skillId yoksa "none" ata (geriye dönük uyumluluk)
      if (!session.skillId) {
        session.skillId = 'none';
      }
      this.sessions.set(session.filePath, session);
    }
  }

  public serialize(): AgentSession[] {
    return Array.from(this.sessions.values());
  }

  public getOrCreateSession(filePath: string): AgentSession {
    const existing = this.sessions.get(filePath);
    if (existing) {
      return existing;
    }

    const fileName = filePath.split(/[\\/]/).pop() ?? filePath;

    const session: AgentSession = {
      id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      filePath,
      fileName,
      status: 'idle',
      lastPrompt: '-',
      messages: [],
      createdAt: Date.now(),
      modelId: DEFAULT_MODEL_ID,
      skillId: 'none'
    };

    this.sessions.set(filePath, session);
    return session;
  }

  public getSession(filePath: string): AgentSession | undefined {
    return this.sessions.get(filePath);
  }

  public getAllSessions(): AgentSession[] {
    return Array.from(this.sessions.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  public setModel(filePath: string, modelId: string): void {
    const session = this.getOrCreateSession(filePath);
    session.modelId = modelId;
  }

  public setSkill(filePath: string, skillId: string): void {
    const session = this.getOrCreateSession(filePath);
    session.skillId = skillId;
  }

  public addUserMessage(filePath: string, content: string): AgentSession {
    const session = this.getOrCreateSession(filePath);
    session.messages.push({
      role: 'user',
      content,
      timestamp: Date.now()
    });
    session.lastPrompt = content;
    return session;
  }

  public addAssistantMessage(filePath: string, content: string): AgentSession {
    const session = this.getOrCreateSession(filePath);
    session.messages.push({
      role: 'assistant',
      content,
      timestamp: Date.now()
    });
    return session;
  }

  public updateStatus(filePath: string, status: SessionStatus): void {
    const session = this.sessions.get(filePath);
    if (!session) return;
    session.status = status;
  }

  public clearSession(filePath: string): void {
    this.sessions.delete(filePath);
  }
}