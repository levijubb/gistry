import * as vscode from 'vscode';
import { commitCommand, HistoryController, type Host } from './controller';
import type { API, GitExtension } from './gitApi';

const controllers = new Set<HistoryController>();
let api: API | undefined;

export function activate(ctx: vscode.ExtensionContext) {
  // Not awaited, and not an extensionDependency: the Git extension can take seconds to start, and
  // the views can show history without it.
  const git = connectGit(ctx);
  void git.then((connected) => (api ??= connected));

  const open = (host: Host, mode: 'view' | 'panel') => {
    const c = new HistoryController(host, ctx, git, mode);
    controllers.add(c);
    return () => {
      controllers.delete(c);
      c.dispose();
    };
  };

  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      'gistry.history',
      {
        resolveWebviewView(view) {
          const close = open(
            {
              webview: view.webview,
              isVisible: () => view.visible,
              onDidChangeVisible: view.onDidChangeVisibility,
            },
            'view'
          );
          view.onDidDispose(close);
        },
      },
      { webviewOptions: { retainContextWhenHidden: true } }
    ),

    vscode.commands.registerCommand('gistry.openInEditor', () => {
      const p = vscode.window.createWebviewPanel('gistry.panel', 'Commit History', vscode.ViewColumn.Active, {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'media')],
      });
      p.iconPath = vscode.Uri.joinPath(ctx.extensionUri, 'media', 'icon.svg');
      const close = open(
        {
          webview: p.webview,
          isVisible: () => p.visible,
          isActive: () => p.active,
          onDidChangeVisible: p.onDidChangeViewState,
          close: () => p.dispose(),
        },
        'panel'
      );
      p.onDidDispose(close);
    }),

    vscode.commands.registerCommand('gistry.focus', () => vscode.commands.executeCommand('gistry.history.focus')),
    vscode.commands.registerCommand('gistry.search', async () => {
      const active = [...controllers].find((c) => c.isActivePanel);
      if (active) return active.openSearch();
      await vscode.commands.executeCommand('gistry.history.focus');
      [...controllers].find((c) => c.mode === 'view')?.openSearch();
    }),
    vscode.commands.registerCommand('gistry.refresh', () => controllers.forEach((c) => c.refresh())),
    vscode.commands.registerCommand('gistry.copySha', (a) => api && commitCommand(api, 'copySha', a)),
    vscode.commands.registerCommand('gistry.copyMessage', (a) => api && commitCommand(api, 'copyMessage', a)),
    vscode.commands.registerCommand('gistry.createBranch', (a) => api && commitCommand(api, 'createBranch', a)),
    vscode.commands.registerCommand('gistry.checkout', (a) => api && commitCommand(api, 'checkout', a)),
    new vscode.Disposable(() => controllers.forEach((c) => c.dispose()))
  );
}

/** Resolves to undefined if Git is disabled or not installed; views are attached later if it's turned on. */
async function connectGit(ctx: vscode.ExtensionContext): Promise<API | undefined> {
  const ext = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (!ext) {
    void vscode.window.showWarningMessage('Gistry needs the built-in Git extension to be enabled.');
    return undefined;
  }
  let git: GitExtension;
  try {
    git = await ext.activate();
  } catch {
    return undefined;
  }
  // getAPI throws while Git is disabled (`git.enabled: false`) or not installed.
  const tryApi = (): API | undefined => {
    try {
      return git.enabled ? git.getAPI(1) : undefined;
    } catch {
      return undefined;
    }
  };
  const connected = tryApi();
  if (!connected) {
    ctx.subscriptions.push(
      git.onDidChangeEnablement((enabled) => {
        if (!enabled || api) return;
        api = tryApi();
        if (api) for (const c of controllers) c.attach(api);
      })
    );
  }
  return connected;
}

export function deactivate() {}
