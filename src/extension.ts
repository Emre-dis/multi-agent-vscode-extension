import * as vscode from 'vscode';
import { SwarmPanelProvider } from './SwarmPanelProvider';

let provider: SwarmPanelProvider | null = null;

export function activate(context: vscode.ExtensionContext) {
  provider = new SwarmPanelProvider(context);

  const treeView = vscode.window.createTreeView('hive.sidebar', {
    treeDataProvider: provider.getTreeProvider(),
    showCollapseAll: false,
  });

  context.subscriptions.push(
    treeView,
    vscode.commands.registerCommand('hive.openSwarm', () => provider?.openOrFocusPanel()),
    vscode.commands.registerCommand('hive.openAgent', (id: string) => provider?.openOrFocusPanel(id)),
    {
      dispose: () => {
        provider?.dispose();
        provider = null;
      },
    }
  );

  provider.openOrFocusPanel();
}

export function deactivate() {
  provider?.dispose();
  provider = null;
}