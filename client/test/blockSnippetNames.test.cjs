const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const { buildSync } = require('esbuild');

class Range {
  constructor(startLine, startCharacter, endLine, endCharacter) {
    this.start = { line: startLine, character: startCharacter };
    this.end = { line: endLine, character: endCharacter };
  }

  get isSingleLine() { return this.start.line === this.end.line; }

  isEqual(other) {
    return this.start.line === other.start.line && this.start.character === other.start.character
      && this.end.line === other.end.line && this.end.character === other.end.character;
  }
}

const commands = new Map();
const vscode = {
  Range,
  SnippetString: class { constructor(value) { this.value = value; } },
  CompletionItemKind: { Snippet: 14 },
  commands: {
    registerCommand(name, fn) { commands.set(name, fn); },
    async executeCommand(name, ...args) { return commands.get(name)?.(...args); }
  },
  window: { onDidChangeActiveTextEditor() {} }
};
const entry = path.resolve(__dirname, '../src/blockSnippetNames.ts');
const compiled = buildSync({ entryPoints: [entry], bundle: true, platform: 'node', external: ['vscode'], write: false });
const loaded = new Module(entry, module);
loaded.require = name => name === 'vscode' ? vscode : require(name);
loaded._compile(compiled.outputFiles[0].text, entry);
const { BlockSnippetNames } = loaded.exports;

function completion(keyword) {
  return {
    kind: vscode.CompletionItemKind.Snippet,
    insertText: new vscode.SnippetString(
      '  ' + keyword + ' ${1:Name} ${2:}=\n    $0\n  END ${1/^([A-Za-z_][A-Za-z0-9_]*).*$/$1/};'
    ),
    keepWhitespace: true
  };
}

function setup() {
  const names = new BlockSnippetNames(assert.fail);
  const lines = ['  CLASS Name =', '    ', '  END Name;', '  CLASS Other =', '  END Other;'];
  const document = {
    uri: 'file:///test.ili',
    languageId: 'interlis',
    version: 1,
    get lineCount() { return lines.length; },
    lineAt(line) { return { text: lines[line] }; }
  };
  const replace = (range, text, own = false) => {
    assert.ok(range.isSingleLine);
    const line = lines[range.start.line];
    lines[range.start.line] = line.slice(0, range.start.character) + text + line.slice(range.end.character);
    document.version++;
    assert.equal(names.onDocumentChange({ document, contentChanges: [{ range, text }] }), own);
  };
  const editor = {
    document,
    selections: [{ active: { line: 0, character: 12 } }],
    async edit(build, options) {
      const version = document.version;
      let edit;
      build({ replace: (range, text) => { edit = { range, text }; } });
      assert.deepEqual(options, { undoStopBefore: false, undoStopAfter: false });
      await Promise.resolve();
      if (document.version !== version) return false;
      replace(edit.range, edit.text, true);
      return true;
    }
  };
  vscode.window.activeTextEditor = editor;
  names.register({ subscriptions: [] });
  const item = completion('CLASS');
  names.adaptCompletions(document, [item]);
  void vscode.commands.executeCommand(item.command.command, ...item.command.arguments);
  return {
    names,
    lines,
    replaceName: (oldValue, newValue) => replace(new Range(0, 8, 0, 8 + oldValue.length), newValue),
    settled: () => new Promise(resolve => setImmediate(resolve))
  };
}

test('replaces only named-block mirrors and preserves snippet positions and whitespace', () => {
  const blocks = ['CLASS', 'STRUCTURE', 'TOPIC', 'ASSOCIATION', 'VIEW', 'GRAPHIC'].map(completion);
  const model = completion('MODEL');
  const modelInsertText = model.insertText;
  const result = { items: [...blocks, model], isIncomplete: false };
  const names = new BlockSnippetNames(assert.fail);
  assert.equal(names.adaptCompletions({ uri: 'file:///test.ili' }, result), result);
  for (const item of blocks) {
    assert.ok(item.insertText.value.endsWith(' ${1:Name} ${2:}=\n    $0\n  END Name;'));
    assert.ok(item.keepWhitespace);
    assert.equal(item.command.command, 'interlis.snippet.trackBlockName');
  }
  assert.equal(model.insertText, modelInsertText);
  assert.equal(model.command, undefined);
});

test('copies only the latest valid name to the END of the inserted block', async () => {
  const editor = setup();
  await editor.settled();
  editor.replaceName('Name', 'Fi');
  editor.replaceName('Fi', 'Final_2 (ABSTRACT) EXTENDS Base');
  await editor.settled();
  assert.equal(editor.lines[2], '  END Final_2;');
  assert.equal(editor.lines[4], '  END Other;');

  editor.replaceName('Final_2', '9bad');
  await editor.settled();
  assert.equal(editor.lines[2], '  END Final_2;');

  await editor.names.finish();
  editor.replaceName('9bad', 'AfterCancel');
  await editor.settled();
  assert.equal(editor.lines[2], '  END Final_2;');
});
