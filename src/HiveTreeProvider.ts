import * as vscode from 'vscode';
import { AgentSession } from './AgentSessionManager';
import { getModelById } from './ModelRegistry';

class HiveTreeItem extends vscode.TreeItem {
  constructor(
    label: string,
    collapsibleState: vscode.TreeItemCollapsibleState,
    description?: string,
    tooltip?: string
  ) {
    super(label, collapsibleState);
    this.description = description;
    this.tooltip = tooltip;
  }
}

export class HiveTreeProvider implements vscode.TreeDataProvider<HiveTreeItem> {
  private _onDidChangeTreeData = new vscode.EventEmitter<HiveTreeItem | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private currentFileLabel = 'No file';
  private sessions: AgentSession[] = [];

  public setCurrentFileLabel(label: string): void {
    this.currentFileLabel = label;
    this.refresh();
  }

  public setSessions(sessions: AgentSession[]): void {
    this.sessions = sessions;
    this.refresh();
  }

  public refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: HiveTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: HiveTreeItem): Thenable<HiveTreeItem[]> {
    if (element) {
      return Promise.resolve([]);
    }

    const items: HiveTreeItem[] = [];

    const currentFileItem = new HiveTreeItem(
      'Current File',
      vscode.TreeItemCollapsibleState.None,
      this.currentFileLabel,
      this.currentFileLabel
    );
    currentFileItem.iconPath = new vscode.ThemeIcon('file-code');
    items.push(currentFileItem);

    if (this.sessions.length === 0) {
      const emptyItem = new HiveTreeItem(
        'No sessions yet',
        vscode.TreeItemCollapsibleState.None,
        '',
        'Open a file and click the Swarm IDE chat button'
      );
      emptyItem.iconPath = new vscode.ThemeIcon('comment-discussion');
      items.push(emptyItem);
      return Promise.resolve(items);
    }

    for (const session of this.sessions) {
      const model = getModelById(session.modelId);
      const icon =
        session.status === 'running'
          ? 'sync~spin'
          : session.status === 'error'
          ? 'error'
          : 'comment-discussion';

      const item = new HiveTreeItem(
        session.fileName,
        vscode.TreeItemCollapsibleState.None,
        model ? `${session.status} · ${model.label}` : session.status,
        `${session.filePath}\nLast Prompt: ${session.lastPrompt}`
      );

      item.iconPath = new vscode.ThemeIcon(icon);
      item.command = {
        command: 'hive.openChatForSession',  // ← güncellendi
        title: 'Open Hive Session',
        arguments: [session.filePath, session.fileName]
      };

      items.push(item);
    }

    return Promise.resolve(items);
  }
}