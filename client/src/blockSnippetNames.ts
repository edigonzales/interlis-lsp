import * as vscode from "vscode";

const BLOCK_KEYWORDS = "CLASS|STRUCTURE|TOPIC|ASSOCIATION|VIEW|GRAPHIC";
export const BLOCK_SNIPPET_HEADER_PREFIX_PATTERN = new RegExp(`^[ \t]*(${BLOCK_KEYWORDS})[ \t]+`, "i");
const BLOCK_SNIPPET_START = new RegExp(
  `^[ \t]*(${BLOCK_KEYWORDS}) \\$\\{1:Name\\} \\$\\{2:\\}=\n[ \t]*\\$0\n[ \t]*END `
);
const END_NAME_MIRROR = "${1/^([A-Za-z_][A-Za-z0-9_]*).*$/$1/};";
const NAME_PATTERN = /^[ \t]*([A-Za-z][A-Za-z0-9_]*)(?=[ \t(=]|$)/;
const END_PATTERN = /^([ \t]*END[ \t]+)([A-Za-z][A-Za-z0-9_]*);[ \t]*$/;
const TRACK_COMMAND = "interlis.snippet.trackBlockName";
const TRACKING_CONTEXT = "interlis.blockSnippetHeader";

type Block = {
  headerLine: number;
  headerPrefix: string;
  endLine: number;
  endPrefix: string;
};

type NameEdit = { range: vscode.Range; text: string };

type Session = {
  editor: vscode.TextEditor;
  blocks: Block[];
  pending?: Promise<void>;
  ownEdit?: { version: number; edits: NameEdit[] };
};

export class BlockSnippetNames {
  private session: Session | undefined;

  constructor(private readonly logError: (error: unknown) => void) {}

  register(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
      vscode.commands.registerCommand(TRACK_COMMAND, (uri: string, keyword: string) => this.start(uri, keyword)),
      vscode.commands.registerCommand("interlis.snippet.cancelBlock", async () => {
        const editor = vscode.window.activeTextEditor;
        await this.finish();
        if (vscode.window.activeTextEditor === editor) {
          await vscode.commands.executeCommand("leaveSnippet");
        }
      }),
      vscode.window.onDidChangeActiveTextEditor(() => { void this.finish(); })
    );
  }

  adaptCompletions(
    document: vscode.TextDocument,
    result: vscode.CompletionList | vscode.CompletionItem[] | null | undefined
  ): typeof result {
    for (const item of Array.isArray(result) ? result : result?.items ?? []) {
      if (item.kind !== vscode.CompletionItemKind.Snippet || !(item.insertText instanceof vscode.SnippetString)
          || item.command) {
        continue;
      }
      const snippet = item.insertText.value;
      const start = BLOCK_SNIPPET_START.exec(snippet);
      const keyword = start?.[1];
      if (!keyword || snippet.slice(start[0].length) !== END_NAME_MIRROR) {
        continue;
      }
      // VS Code applies the transform on Tab. While editing, a native mirror copies the whole placeholder.
      item.insertText = new vscode.SnippetString(start[0] + "Name;");
      item.command = {
        title: "Track INTERLIS block name",
        command: TRACK_COMMAND,
        arguments: [document.uri.toString(), keyword]
      };
    }
    return result;
  }

  private start(uri: string, keyword: string): void {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.toString() !== uri || editor.document.languageId !== "interlis") {
      return;
    }
    const { document } = editor;
    const blocks = new Map<number, Block>();
    for (const { active } of editor.selections) {
      const headerLine = active.line;
      const endLine = headerLine + 2;
      if (endLine >= document.lineCount) {
        continue;
      }
      const header = document.lineAt(headerLine).text;
      const prefix = BLOCK_SNIPPET_HEADER_PREFIX_PATTERN.exec(header);
      const end = END_PATTERN.exec(document.lineAt(endLine).text);
      if (prefix?.[1] === keyword && active.character >= prefix[0].length
          && header.trimEnd().endsWith("=") && !document.lineAt(headerLine + 1).text.trim()
          && end?.[1] && end[2] === "Name") {
        blocks.set(headerLine, { headerLine, headerPrefix: prefix[0], endLine, endPrefix: end[1] });
      }
    }
    if (blocks.size > 0) {
      const session = { editor, blocks: [...blocks.values()] };
      this.session = session;
      void vscode.commands.executeCommand("setContext", TRACKING_CONTEXT, true);
      this.requestSync(session);
    }
  }

  onSelectionChange({ textEditor, selections }: vscode.TextEditorSelectionChangeEvent): void {
    const session = this.session;
    if (session?.editor === textEditor && !selections.every(({ active }) =>
      session.blocks.some(block =>
        active.line === block.headerLine && active.character >= block.headerPrefix.length
        && active.character <= textEditor.document.lineAt(active.line).text.lastIndexOf("=")))) {
      void this.finish();
    }
  }

  onDocumentChange(event: vscode.TextDocumentChangeEvent): boolean {
    const session = this.session;
    const { document, contentChanges } = event;
    if (!session || session.editor.document !== document || contentChanges.length === 0) {
      return false;
    }
    const own = session.ownEdit;
    if (own?.version === document.version && own.edits.length === contentChanges.length
        && contentChanges.every(change => own.edits.some(edit => edit.range.isEqual(change.range) && edit.text === change.text))) {
      return true;
    }

    const changes = contentChanges.map(change => ({
      range: change.range,
      lineDelta: (change.text.match(/\r\n|\r|\n/g)?.length ?? 0) - (change.range.end.line - change.range.start.line)
    }));
    const undoOrRedo = event.reason !== undefined;
    let headerChanged = false;
    session.blocks = session.blocks.flatMap(block => {
      let { headerLine, endLine } = block;
      for (const { range, lineDelta } of changes) {
        if (range.end.line < block.headerLine) {
          headerLine += lineDelta;
        } else if (range.start.line <= block.headerLine) {
          if (range.start.line !== block.headerLine || range.start.character < block.headerPrefix.length) {
            return [];
          }
          headerChanged = true;
        }

        if (range.end.line < block.endLine) {
          endLine += lineDelta;
        } else if (range.start.line <= block.endLine && (!undoOrRedo || !range.isSingleLine || lineDelta !== 0)) {
          return [];
        }
      }
      return [{ ...block, headerLine, endLine }];
    });
    if (session.blocks.length === 0) {
      this.clear(session);
    } else if (headerChanged && !undoOrRedo) {
      this.requestSync(session);
    }
    return false;
  }

  pendingSync(): Promise<void> | undefined {
    return this.session?.pending;
  }

  async finish(): Promise<void> {
    const session = this.session;
    if (session) {
      await session.pending;
      this.clear(session);
    }
  }

  private clear(session: Session): void {
    if (this.session === session) {
      this.session = undefined;
      void vscode.commands.executeCommand("setContext", TRACKING_CONTEXT, false);
    }
  }

  private requestSync(session: Session): void {
    session.pending ??= this.syncNames(session).catch(this.logError).finally(() => {
      delete session.pending;
    });
  }

  private async syncNames(session: Session): Promise<void> {
    const { editor } = session;
    const { document } = editor;
    while (this.session === session && !document.isClosed && vscode.window.activeTextEditor === editor) {
      const version = document.version;
      const edits = session.blocks.flatMap(block => {
        if (block.headerLine >= block.endLine || block.endLine >= document.lineCount) {
          return [];
        }
        const header = document.lineAt(block.headerLine).text;
        const name = header.startsWith(block.headerPrefix)
          ? NAME_PATTERN.exec(header.slice(block.headerPrefix.length))?.[1]
          : undefined;
        const end = END_PATTERN.exec(document.lineAt(block.endLine).text);
        const oldName = end?.[2];
        if (!name || !oldName || oldName === name || end?.[1] !== block.endPrefix) {
          return [];
        }
        const start = block.endPrefix.length;
        return [{ range: new vscode.Range(block.endLine, start, block.endLine, start + oldName.length), text: name }];
      });
      if (edits.length === 0) {
        return;
      }
      session.ownEdit = { version: version + 1, edits };
      try {
        // TextEditor.edit checks the captured version when the editor applies these ranges.
        await editor.edit(builder => {
          for (const { range, text } of edits) {
            builder.replace(range, text);
          }
        }, { undoStopBefore: false, undoStopAfter: false });
      } finally {
        delete session.ownEdit;
      }
      if (document.version === version) {
        return;
      }
    }
  }
}
