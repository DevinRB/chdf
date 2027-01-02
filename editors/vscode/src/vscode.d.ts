// Minimal ambient VS Code API declarations used by `editors/vscode/src/extension.ts`
// so the companion extension builds and type-checks with zero external `@types/vscode` install.

export interface Disposable {
  dispose(): unknown;
}

export interface Uri {
  readonly fsPath: string;
  toString(): string;
}

export interface Position {
  readonly line: number;
  readonly character: number;
}

export interface Range {
  readonly start: Position;
  readonly end: Position;
}

export interface TextDocument {
  readonly uri: Uri;
  readonly fileName: string;
  readonly languageId: string;
  getText(): string;
}

export interface TextEditor {
  readonly document: TextDocument;
  readonly selection: { readonly active: Position };
}

export interface WorkspaceFolder {
  readonly uri: Uri;
  readonly name: string;
}

export interface WorkspaceConfiguration {
  get<T>(section: string, defaultValue?: T): T;
}

export interface StatusBarItem extends Disposable {
  text: string;
  tooltip?: string;
  command?: string;
  show(): void;
  hide(): void;
}

export interface OutputChannel extends Disposable {
  clear(): void;
  appendLine(value: string): void;
  show(preserveFocus?: boolean): void;
}

export interface Terminal extends Disposable {
  show(preserveFocus?: boolean): void;
  sendText(text: string): void;
}

export interface Webview {
  html: string;
  onDidReceiveMessage?(listener: (message: unknown) => unknown): Disposable;
}

export interface WebviewPanel extends Disposable {
  readonly webview: Webview;
  title: string;
  reveal(viewColumn?: number, preserveFocus?: boolean): void;
  onDidDispose(listener: () => void): Disposable;
}

export interface CodeLens {
  readonly range: Range;
  readonly command?: {
    readonly title: string;
    readonly command: string;
    readonly tooltip?: string;
    readonly arguments?: readonly unknown[];
  };
}

export interface CodeLensProvider {
  provideCodeLenses(document: TextDocument): CodeLens[] | Promise<CodeLens[]>;
}

export interface ExtensionContext {
  readonly subscriptions: Disposable[];
}

export interface FileSystemWatcher extends Disposable {
  onDidChange(listener: () => void): Disposable;
  onDidCreate(listener: () => void): Disposable;
  onDidDelete(listener: () => void): Disposable;
}

export interface VscodeApi {
  readonly StatusBarAlignment: { readonly Left: number; readonly Right: number };
  readonly ViewColumn: { readonly Beside: number };
  readonly Range: new (startLine: number, startChar: number, endLine: number, endChar: number) => Range;
  readonly CodeLens: new (range: Range, command?: CodeLens["command"]) => CodeLens;
  readonly workspace: {
    readonly workspaceFolders?: readonly WorkspaceFolder[];
    getConfiguration(section?: string): WorkspaceConfiguration;
    onDidChangeConfiguration(listener: (e: { affectsConfiguration(section: string): boolean }) => void): Disposable;
    onDidSaveTextDocument(listener: (doc: TextDocument) => void): Disposable;
    createFileSystemWatcher(globPattern: string): FileSystemWatcher;
  };
  readonly window: {
    readonly activeTextEditor?: TextEditor;
    onDidChangeActiveTextEditor?(listener: (editor: TextEditor | undefined) => void): Disposable;
    createStatusBarItem(alignment?: number, priority?: number): StatusBarItem;
    createOutputChannel(name: string): OutputChannel;
    createTerminal(name?: string): Terminal;
    createWebviewPanel(viewType: string, title: string, showOptions: number, options?: { readonly enableScripts?: boolean }): WebviewPanel;
    showInputBox(options?: { readonly prompt?: string; readonly placeHolder?: string; readonly value?: string }): Promise<string | undefined>;
    showQuickPick(items: readonly string[], options?: { readonly placeHolder?: string }): Promise<string | undefined>;
    showInformationMessage(message: string): Thenable<unknown> | void;
    showWarningMessage(message: string): Thenable<unknown> | void;
  };
  readonly commands: {
    registerCommand(command: string, callback: (...args: unknown[]) => unknown): Disposable;
  };
  readonly languages: {
    registerCodeLensProvider(selector: readonly { readonly language: string }[], provider: CodeLensProvider): Disposable;
  };
  readonly env?: {
    readonly shell?: string;
  };
  readonly extensions: {
    getExtension(extensionId: string): {
      readonly isActive: boolean;
      activate(): Promise<unknown>;
      readonly exports?: { getAPI?(version: number): { configurePlugin(pluginId: string, configuration: unknown): void } | undefined };
    } | undefined;
  };
}
