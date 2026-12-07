import * as path from "path";
import * as vscode from "vscode";
import {
  ActionMessage,
  ClientState,
  ExportSvgAction,
  RequestExportSvgAction,
  type GLSPClient,
  RequestModelAction,
  TriggerLayoutAction
} from "@eclipse-glsp/protocol";
import { GlspEditorProvider, GlspVscodeConnector } from "@eclipse-glsp/vscode-integration/node";
import { LanguageClient } from "vscode-languageclient/node";
import { ReloadableWebviewEndpoint } from "./reloadableWebviewEndpoint";
import { RecoverableGlspVscodeServer } from "./recoverableGlspServer";
import { reuseOpenTextEditorColumn } from "./textNavigation";
import { ensureInkscapeNamespace, ensureWhiteSvgBackground } from "./svgExport";

export const DIAGRAM_EDITOR_VIEW_TYPE = "interlis.diagramEditor";
const GLSP_ENDPOINT_REQUEST = "interlis/glspEndpoint";
const DEFAULT_DIAGRAM_TYPE = "interlis-uml";
const POST_REFRESH_KICK_DELAYS_MS = [0, 60, 180, 420] as const;
const REFRESH_RETRY_DELAYS_MS = [140, 360, 860] as const;
const STARTUP_RECOVERY_DELAYS_MS = [120, 360, 960] as const;
const GLSP_RECONNECT_DELAYS_MS = [250, 1000, 3000, 10000] as const;

const CFG_AUTO_OPEN_BESIDE = "diagram.autoOpenBeside";
const BLANK_SOURCE_STATUS_TITLE = "Source file is empty";
const BLANK_SOURCE_STATUS_DETAIL = "Add INTERLIS content and save to render the diagram.";

type GetClient = () => LanguageClient | undefined;
type DiagramDebugLogger = ((message: string) => void) | undefined;
type DiagramLoadFailureReason = "startup-error" | "timeout" | "load-error";
type DiagramReadyMessage = {
  type: "interlis:diagramReady";
  clientId?: string;
  sourceUri?: string;
  reason?: string;
};
type DiagramLoadFailedMessage = {
  type: "interlis:diagramLoadFailed";
  clientId?: string;
  sourceUri?: string;
  message?: string;
  detail?: string;
  reason?: DiagramLoadFailureReason;
};
type DiagramSvgExportedMessage = {
  type: "interlis:svgExported";
  clientId?: string;
  sourceUri?: string;
  scope: "viewport";
  svg?: string;
};
type DiagramSvgExportFailedMessage = {
  type: "interlis:svgExportFailed";
  clientId?: string;
  sourceUri?: string;
  scope: "viewport";
  message?: string;
};
type DiagramStatusKind = "warning" | "error";
type DiagramStatusCommand = {
  type: "interlis:diagramStatus";
  clear?: boolean;
  kind?: DiagramStatusKind;
  title?: string;
  detail?: string;
};
type DiagramRecoverCommand = {
  type: "interlis:recoverStartup";
  attempt: number;
  reason?: DiagramLoadFailureReason;
};
type DiagramViewportExportCommand = {
  type: "interlis:exportSvgViewport";
};
type SvgExportScope = "full" | "visible";

type GlspEndpoint = {
  protocol?: string;
  host: string;
  port: number;
  path: string;
  diagramType?: string;
};

let glspServer: RecoverableGlspVscodeServer | undefined;
let glspConnector: GlspVscodeConnector | undefined;
let registrationPromise: Promise<void> | undefined;
let registeredDiagramType = DEFAULT_DIAGRAM_TYPE;
let lastInterlisSourceUri: vscode.Uri | undefined;
let diagramExtensionUri: vscode.Uri | undefined;
let hostGlspClient: GLSPClient | undefined;
let hostGlspClientState = ClientState.Initial;
const pendingRefreshRetryTimers = new Map<string, ReturnType<typeof setTimeout>[]>();
const pendingRefreshSources = new Map<string, string>();
const readyDiagramClientIds = new Set<string>();
const everReadyDiagramClientIds = new Set<string>();
const knownDiagramClientUris = new Map<string, string>();
const startupRecoveryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const startupRecoveryAttempts = new Map<string, number>();
let glspReconnectTimer: ReturnType<typeof setTimeout> | undefined;
let glspReconnectPromise: Promise<void> | undefined;
let glspReconnectAttempt = 0;
let glspTransportDisposed = false;
const diagramStatusByUri = new Map<string, DiagramStatusCommand>();
const panelMessageSubscriptions = new WeakMap<vscode.WebviewPanel, vscode.Disposable>();
const autoOpenedDiagramUris = new Set<string>();
const suppressedAutoOpenUris = new Set<string>();
let diagramDebugLogger: DiagramDebugLogger;

export function setDiagramDebugLogger(logger: DiagramDebugLogger): void {
  diagramDebugLogger = logger;
}

class InterlisGlspEditorProvider extends GlspEditorProvider {
  override diagramType: string;
  private diagramViewCount = 0;

  constructor(
    connector: GlspVscodeConnector,
    private readonly extensionUri: vscode.Uri,
    diagramType: string
  ) {
    super(connector);
    this.diagramType = diagramType;
  }

  override async resolveCustomEditor(
    document: vscode.CustomDocument,
    webviewPanel: vscode.WebviewPanel,
    token: vscode.CancellationToken
  ): Promise<void> {
    const diagramIdentifier = {
      diagramType: this.diagramType,
      uri: serializeDiagramUri(document.uri),
      clientId: `${this.diagramType}_${this.diagramViewCount++}`
    };

    const endpoint = new ReloadableWebviewEndpoint(
      {
        diagramIdentifier,
        messenger: this.glspVscodeConnector.messenger,
        webviewPanel
      },
      {
        onWebviewReady: () => {
          markDiagramClientNotReady(diagramIdentifier.clientId, document.uri, "webview-ready");
          logDiagramDebug(
            `DIAGRAM_WEBVIEW status=ready clientId=${diagramIdentifier.clientId} uri=${document.uri.toString()}`
          );
        },
        onIdentifierSent: phase => {
          logDiagramDebug(
            `DIAGRAM_HANDSHAKE status=identifier-sent phase=${phase} clientId=${diagramIdentifier.clientId} uri=${document.uri.toString()}`
          );
        }
      }
    );

    void this.glspVscodeConnector.registerClient({
      clientId: diagramIdentifier.clientId,
      diagramType: diagramIdentifier.diagramType,
      document,
      webviewEndpoint: endpoint
    });

    this.setUpWebview(document, webviewPanel, token, diagramIdentifier.clientId);
  }

  override setUpWebview(
    document: vscode.CustomDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken,
    clientId: string
  ): void {
    const webview = webviewPanel.webview;
    markDiagramClientNotReady(clientId, document.uri, "webview-setup");
    ensureDiagramPanelMessageBridge(webviewPanel);

    webview.options = {
      enableScripts: true,
      localResourceRoots: [
        this.extensionUri,
        vscode.Uri.joinPath(this.extensionUri, "dist"),
        vscode.Uri.joinPath(this.extensionUri, "node_modules")
      ]
    };

    const title = path.basename(document.uri.path || document.uri.fsPath || "model.ili");
    webviewPanel.title = `INTERLIS Diagram: ${title}`;
    webviewPanel.webview.html = createDiagramWebviewHtml(this.extensionUri, webview, clientId, title);
    webviewPanel.onDidDispose(() => {
      clearDiagramClientState(clientId);
    });

    webviewPanel.onDidChangeViewState(event => {
      if (event.webviewPanel.visible) {
        sendKickLayoutMessageToPanel(event.webviewPanel);
        if (shouldRefreshPanelOnVisible(document.uri, clientId)) {
          refreshDiagramByUri(document.uri, true, "panel-visible");
        } else {
          logDiagramDebug(`DIAGRAM_REFRESH source=panel-visible status=skipped reason=viewport-stable clientId=${clientId} uri=${document.uri.toString()}`);
        }
      }
    });
  }
}

function serializeDiagramUri(uri: vscode.Uri): string {
  let uriString = uri.toString();
  const match = uriString.match(/file:\/\/\/([a-z])%3A/i);
  if (match) {
    uriString = "file:///" + match[1] + ":" + uriString.substring(match[0].length);
  }
  return uriString;
}

export async function registerInterlisDiagramEditor(context: vscode.ExtensionContext, getClient: GetClient): Promise<void> {
  if (registrationPromise) {
    return registrationPromise;
  }

  registrationPromise = (async () => {
    if (glspConnector) {
      return;
    }

    glspTransportDisposed = false;

    const client = getClient();
    if (!client) {
      throw new Error("Language server is not available.");
    }
    diagramExtensionUri = context.extensionUri;

    const endpoint = await client.sendRequest<GlspEndpoint>(GLSP_ENDPOINT_REQUEST);
    validateEndpoint(endpoint);

    const diagramType = endpoint.diagramType && endpoint.diagramType.trim().length > 0
      ? endpoint.diagramType.trim()
      : DEFAULT_DIAGRAM_TYPE;
    registeredDiagramType = diagramType;

    glspServer = new RecoverableGlspVscodeServer({
      clientId: "interlis-vscode",
      clientName: "INTERLIS VSCode",
      connectionOptions: {
        protocol: normalizeProtocol(endpoint.protocol),
        host: endpoint.host,
        port: endpoint.port,
        path: normalizePath(endpoint.path)
      }
    }, message => logDiagramDebug(message));
    await glspServer.start();
    await bindHostGlspTransportState(context, glspServer);

    glspConnector = new GlspVscodeConnector({
      server: glspServer,
      logging: false,
      onBeforeReceiveMessageFromClient: (message, callback) => {
        if (isExportSvgActionMessage(message)) {
          void handleFullSvgExportAction(message);
          callback(undefined, false);
          return;
        }
        callback(reuseOpenTextEditorColumn(message));
      }
    });

    const provider = new InterlisGlspEditorProvider(glspConnector, context.extensionUri, diagramType);

    context.subscriptions.push(glspServer);
    context.subscriptions.push(glspConnector);
    context.subscriptions.push(new vscode.Disposable(() => {
      glspTransportDisposed = true;
      clearGlspReconnectTimer();
      glspServer = undefined;
      glspConnector = undefined;
      hostGlspClient = undefined;
      hostGlspClientState = ClientState.Initial;
      glspReconnectPromise = undefined;
      glspReconnectAttempt = 0;
      registrationPromise = undefined;
    }));
    context.subscriptions.push(
      vscode.window.registerCustomEditorProvider(
        DIAGRAM_EDITOR_VIEW_TYPE,
        provider,
        {
          supportsMultipleEditorsPerDocument: true,
          webviewOptions: { retainContextWhenHidden: true }
        }
      )
    );
  })().catch(error => {
    registrationPromise = undefined;
    throw error;
  });

  return registrationPromise;
}

export function registerInterlisDiagramCommands(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand("interlis.diagram.open", async (resource?: unknown) => {
      const sourceUri = resolveInterlisSourceUri(resource);
      if (!sourceUri) {
        vscode.window.showWarningMessage("Open an .ili file first.");
        return;
      }
      if (await isBlankInterlisSource(sourceUri)) {
        vscode.window.showInformationMessage("The INTERLIS file is empty. Add content and save to render the diagram.");
        return;
      }
      lastInterlisSourceUri = sourceUri;
      await openInterlisDiagramBeside(sourceUri, true);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("interlis.diagram.refresh", () => {
      if (!glspConnector) {
        vscode.window.showWarningMessage("INTERLIS diagram editor is not ready.");
        return;
      }

      const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
      if (!(activeTab?.input instanceof vscode.TabInputCustom)
        || activeTab.input.viewType !== DIAGRAM_EDITOR_VIEW_TYPE) {
        vscode.window.showWarningMessage("Open an INTERLIS diagram editor tab first.");
        return;
      }

      refreshDiagramByUri(activeTab.input.uri, true, "manual-refresh");
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("interlis.diagram.autoLayout", () => {
      if (!glspConnector) {
        vscode.window.showWarningMessage("INTERLIS diagram editor is not ready.");
        return;
      }

      const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
      if (!(activeTab?.input instanceof vscode.TabInputCustom)
        || activeTab.input.viewType !== DIAGRAM_EDITOR_VIEW_TYPE) {
        vscode.window.showWarningMessage("Open an INTERLIS diagram editor tab first.");
        return;
      }

      glspConnector.dispatchAction(TriggerLayoutAction.create());
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("interlis.diagram.exportSvg", () => {
      const activeClient = getReadyActiveDiagramClient();
      if (!activeClient || !glspConnector) {
        return;
      }

      glspConnector.dispatchAction(
        RequestExportSvgAction.create(),
        activeClient.clientId
      );
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("interlis.diagram.exportSvgViewport", () => {
      const activeClient = getReadyActiveDiagramClient();
      if (!activeClient) {
        return;
      }

      void activeClient.panel.webview.postMessage({
        type: "interlis:exportSvgViewport"
      } satisfies DiagramViewportExportCommand).then(delivered => {
        if (!delivered) {
          vscode.window.showErrorMessage("The INTERLIS diagram webview is no longer available.");
        }
      }, error => {
        vscode.window.showErrorMessage(`Failed to request SVG export: ${error instanceof Error ? error.message : String(error)}`);
      });
    })
  );
}

export async function maybeAutoOpenDiagram(editor: vscode.TextEditor | undefined): Promise<void> {
  if (!editor) {
    return;
  }
  const document = editor.document;
  if (!isInterlisFileDocument(document)) {
    return;
  }
  lastInterlisSourceUri = document.uri;
  if (!isDiagramAutoOpenEnabled()) {
    return;
  }

  const key = document.uri.toString();
  if (isBlankInterlisDocument(document)) {
    suppressedAutoOpenUris.add(key);
    return;
  }
  if (suppressedAutoOpenUris.has(key)) {
    return;
  }
  if (autoOpenedDiagramUris.has(key)) {
    return;
  }
  if (isDiagramTabAlreadyOpen(document.uri)) {
    autoOpenedDiagramUris.add(key);
    return;
  }

  await openInterlisDiagramBeside(document.uri, true);
  autoOpenedDiagramUris.add(key);
}

export function forgetAutoOpenedDiagram(document: vscode.TextDocument): void {
  if (!isInterlisFileDocument(document)) {
    return;
  }
  cancelScheduledDiagramRefresh(document);
  clearPendingRefresh(document.uri);
  clearRefreshRetryTimers(document.uri);
  const key = document.uri.toString();
  autoOpenedDiagramUris.delete(key);
  suppressedAutoOpenUris.delete(key);
}

export function refreshOpenDiagramByUri(uri: vscode.Uri): boolean {
  return refreshDiagramByUri(uri, true, "compileFinished");
}

export function refreshOpenDiagramsForUmlSettings(): void {
  const clientMap = getConnectorClientMap();
  if (!clientMap) {
    return;
  }

  const uris = new Map<string, vscode.Uri>();
  for (const client of clientMap.values()) {
    const uri = client?.document?.uri;
    if (uri) {
      uris.set(uri.toString(), uri);
    }
  }

  for (const uri of uris.values()) {
    refreshDiagramByUri(uri, true, "uml-settings-change");
  }
}

export function cancelScheduledDiagramRefresh(document: vscode.TextDocument): void {
  clearPendingRefresh(document.uri);
  clearRefreshRetryTimers(document.uri);
}

async function openInterlisDiagramBeside(uri: vscode.Uri, preserveFocus: boolean): Promise<void> {
  await vscode.commands.executeCommand(
    "vscode.openWith",
    uri,
    DIAGRAM_EDITOR_VIEW_TYPE,
    {
      viewColumn: vscode.ViewColumn.Beside,
      preserveFocus,
      preview: false
    } as vscode.TextDocumentShowOptions
  );
  refreshDiagramByUri(uri, true, "open");
}

function isDiagramTabAlreadyOpen(uri: vscode.Uri): boolean {
  const key = uri.toString();
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input;
      if (!(input instanceof vscode.TabInputCustom)) {
        continue;
      }
      if (input.viewType === DIAGRAM_EDITOR_VIEW_TYPE && input.uri.toString() === key) {
        return true;
      }
    }
  }
  return false;
}

function isDiagramAutoOpenEnabled(): boolean {
  return vscode.workspace.getConfiguration("interlisLsp").get<boolean>(CFG_AUTO_OPEN_BESIDE) ?? true;
}

function ensureDiagramPanelMessageBridge(panel: vscode.WebviewPanel): void {
  if (panelMessageSubscriptions.has(panel)) {
    return;
  }

  const disposable = panel.webview.onDidReceiveMessage(message => {
    handleDiagramPanelMessage(message);
  });
  panelMessageSubscriptions.set(panel, disposable);
  panel.onDidDispose(() => {
    disposable.dispose();
    panelMessageSubscriptions.delete(panel);
    clearDiagramClientStatesForPanel(panel);
  });
}

function handleDiagramPanelMessage(message: unknown): void {
  if (isDiagramReadyMessage(message)) {
    handleDiagramReadyMessage(message);
    return;
  }
  if (isDiagramLoadFailedMessage(message)) {
    handleDiagramLoadFailedMessage(message);
    return;
  }
  if (isDiagramSvgExportedMessage(message)) {
    if (message.scope === "viewport") {
      void saveSvgExport(message.svg, "visible", message.clientId, message.sourceUri);
    }
    return;
  }
  if (isDiagramSvgExportFailedMessage(message)) {
    const detail = message.message?.trim() || "The visible diagram could not be exported as SVG.";
    vscode.window.showWarningMessage(detail);
  }
}

async function handleFullSvgExportAction(message: ActionMessage<ExportSvgAction>): Promise<void> {
  await saveSvgExport(message.action.svg, "full", message.clientId);
}

function handleDiagramReadyMessage(message: DiagramReadyMessage): void {
  if (!message.clientId) {
    return;
  }

  const uri = resolveDiagramMessageUri(message.clientId, message.sourceUri);
  if (!uri) {
    logDiagramDebug(`DIAGRAM_CLIENT status=ready clientId=${message.clientId} uri=<unknown>`);
    return;
  }

  readyDiagramClientIds.add(message.clientId);
  everReadyDiagramClientIds.add(message.clientId);
  clearStartupRecovery(message.clientId);
  knownDiagramClientUris.set(message.clientId, uri.toString());
  const reasonSuffix = message.reason ? ` reason=${message.reason}` : "";
  logDiagramDebug(`DIAGRAM_CLIENT status=ready clientId=${message.clientId}${reasonSuffix} uri=${uri.toString()}`);
  sendDiagramStatusToClient(message.clientId, uri);
  flushPendingRefresh(uri, "ready");
}

function handleDiagramLoadFailedMessage(message: DiagramLoadFailedMessage): void {
  if (message.clientId) {
    readyDiagramClientIds.delete(message.clientId);
  }

  const uri = resolveDiagramMessageUri(message.clientId, message.sourceUri);
  const uriText = uri?.toString() ?? message.sourceUri ?? "<unknown>";
  const summary = message.message?.trim() || "Diagram load failed";
  const detail = message.detail?.trim();
  const detailSuffix = detail ? `\n${detail}` : "";
  logDiagramDebug(
    `DIAGRAM_LOAD failed clientId=${message.clientId ?? "<unknown>"} uri=${uriText} message=${summary}${detailSuffix}`
  );

  if (message.clientId && uri) {
    scheduleStartupRecovery(message.clientId, uri, message.reason);
  }
}

function refreshDiagramByUri(uri: vscode.Uri, allowRetry = true, source = "unknown"): boolean {
  logDiagramDebug(`DIAGRAM_REFRESH source=${source} status=requested uri=${uri.toString()}`);

  if (!glspConnector) {
    logDiagramDebug(`DIAGRAM_REFRESH source=${source} status=skipped reason=no-connector uri=${uri.toString()}`);
    return false;
  }

  const clients = findDiagramClients(uri);
  for (const { clientId, client } of clients) {
    const ready = readyDiagramClientIds.has(clientId);
    logDiagramDebug(
      `DIAGRAM_CLIENT source=${source} clientId=${clientId} status=${ready ? "ready" : "not-ready"} transport=${describeHostGlspState(hostGlspClientState)} uri=${uri.toString()}`
    );
  }

  if (!isHostGlspTransportReady()) {
    rememberPendingRefresh(uri, source);
    if (allowRetry) {
      scheduleRefreshRetry(uri, source);
    }
    logDiagramDebug(
      `DIAGRAM_TRANSPORT source=${source} status=unavailable state=${describeHostGlspState(hostGlspClientState)} uri=${uri.toString()}`
    );
    logDiagramDebug(
      `DIAGRAM_REFRESH source=${source} status=${allowRetry ? "queued" : "waiting"} reason=server-not-running state=${describeHostGlspState(hostGlspClientState)} uri=${uri.toString()}`
    );
    return false;
  }

  const readyClients = clients.filter(({ clientId }) => readyDiagramClientIds.has(clientId));
  if (clients.length === 0) {
    if (allowRetry && isDiagramTabAlreadyOpen(uri)) {
      rememberPendingRefresh(uri, source);
      logDiagramDebug(`DIAGRAM_REFRESH source=${source} status=queued reason=no-client uri=${uri.toString()}`);
      scheduleRefreshRetry(uri, source);
    } else {
      clearPendingRefresh(uri);
      logDiagramDebug(`DIAGRAM_REFRESH source=${source} status=skipped reason=no-open-diagram uri=${uri.toString()}`);
    }
    return false;
  }

  if (readyClients.length === 0) {
    rememberPendingRefresh(uri, source);
    if (allowRetry) {
      logDiagramDebug(`DIAGRAM_REFRESH source=${source} status=queued reason=client-not-ready clients=${clients.length} uri=${uri.toString()}`);
      scheduleRefreshRetry(uri, source);
    } else {
      logDiagramDebug(`DIAGRAM_REFRESH source=${source} status=waiting reason=client-not-ready clients=${clients.length} uri=${uri.toString()}`);
    }
    return false;
  }

  if (readyClients.length === clients.length) {
    clearRefreshRetryTimers(uri);
    clearPendingRefresh(uri);
  } else if (allowRetry) {
    rememberPendingRefresh(uri, source);
    logDiagramDebug(`DIAGRAM_REFRESH source=${source} status=partial ready=${readyClients.length} total=${clients.length} uri=${uri.toString()}`);
    scheduleRefreshRetry(uri, source);
  } else {
    logDiagramDebug(`DIAGRAM_REFRESH source=${source} status=partial-wait ready=${readyClients.length} total=${clients.length} uri=${uri.toString()}`);
  }

  for (const { clientId, client } of readyClients) {
    glspConnector.dispatchAction(
      RequestModelAction.create({
        options: {
          sourceUri: uri.toString(),
          diagramType: registeredDiagramType
        }
      }),
      clientId
    );
    sendKickLayoutMessage(client);
  }

  logDiagramDebug(`DIAGRAM_REFRESH source=${source} status=dispatched clients=${readyClients.length} uri=${uri.toString()}`);
  return true;
}

function shouldRefreshPanelOnVisible(uri: vscode.Uri, clientId: string): boolean {
  return pendingRefreshSources.has(uri.toString()) || !readyDiagramClientIds.has(clientId);
}

function findDiagramClients(uri: vscode.Uri): Array<{ clientId: string; client: ConnectorClientLike }> {
  const key = uri.toString();
  const clientMap = getConnectorClientMap();
  if (!clientMap) {
    return [];
  }

  const result: Array<{ clientId: string; client: ConnectorClientLike }> = [];
  for (const [clientId, client] of clientMap.entries()) {
    if (client?.document?.uri?.toString() === key) {
      result.push({ clientId, client });
    }
  }
  return result;
}

function getConnectorClientMap(): Map<string, ConnectorClientLike> | undefined {
  if (!glspConnector) {
    return undefined;
  }

  const connector = glspConnector as unknown as { clientMap?: Map<string, ConnectorClientLike> };
  return connector.clientMap instanceof Map ? connector.clientMap : undefined;
}

function flushPendingRefresh(uri: vscode.Uri, trigger: string): void {
  const source = pendingRefreshSources.get(uri.toString());
  if (!source) {
    return;
  }
  refreshDiagramByUri(uri, false, `${source}:${trigger}`);
}

function rememberPendingRefresh(uri: vscode.Uri, source: string): void {
  const key = uri.toString();
  if (source.includes(":retry+") && pendingRefreshSources.has(key)) {
    return;
  }
  pendingRefreshSources.set(key, source);
}

function clearPendingRefresh(uri: vscode.Uri): void {
  pendingRefreshSources.delete(uri.toString());
}

function markDiagramClientNotReady(clientId: string, uri: vscode.Uri, reason: string): void {
  readyDiagramClientIds.delete(clientId);
  knownDiagramClientUris.set(clientId, uri.toString());
  logDiagramDebug(`DIAGRAM_CLIENT status=not-ready clientId=${clientId} reason=${reason} uri=${uri.toString()}`);
}

function clearDiagramClientState(clientId: string): void {
  readyDiagramClientIds.delete(clientId);
  everReadyDiagramClientIds.delete(clientId);
  knownDiagramClientUris.delete(clientId);
  clearStartupRecovery(clientId);
}

function clearDiagramClientStatesForPanel(panel: vscode.WebviewPanel): void {
  const clientMap = getConnectorClientMap();
  if (!clientMap) {
    return;
  }
  for (const [clientId, client] of clientMap.entries()) {
    if (client.webviewEndpoint?.webviewPanel === panel) {
      clearDiagramClientState(clientId);
    }
  }
}

function resolveDiagramMessageUri(clientId: string | undefined, sourceUri: string | undefined): vscode.Uri | undefined {
  const rawUri = sourceUri ?? (clientId ? knownDiagramClientUris.get(clientId) : undefined);
  if (!rawUri) {
    return undefined;
  }
  try {
    return vscode.Uri.parse(rawUri);
  } catch {
    return undefined;
  }
}

function resolveDiagramSourceUriForClient(clientId: string | undefined, sourceUri: string | undefined): vscode.Uri | undefined {
  const clientUri = clientId ? getConnectorClientMap()?.get(clientId)?.document?.uri : undefined;
  return clientUri ?? resolveDiagramMessageUri(clientId, sourceUri);
}

function isDiagramReadyMessage(message: unknown): message is DiagramReadyMessage {
  return typeof message === "object"
    && message !== null
    && (message as DiagramReadyMessage).type === "interlis:diagramReady";
}

function isDiagramLoadFailedMessage(message: unknown): message is DiagramLoadFailedMessage {
  return typeof message === "object"
    && message !== null
    && (message as DiagramLoadFailedMessage).type === "interlis:diagramLoadFailed";
}

function isDiagramSvgExportedMessage(message: unknown): message is DiagramSvgExportedMessage {
  return typeof message === "object"
    && message !== null
    && (message as DiagramSvgExportedMessage).type === "interlis:svgExported";
}

function isDiagramSvgExportFailedMessage(message: unknown): message is DiagramSvgExportFailedMessage {
  return typeof message === "object"
    && message !== null
    && (message as DiagramSvgExportFailedMessage).type === "interlis:svgExportFailed";
}

function isExportSvgActionMessage(message: unknown): message is ActionMessage<ExportSvgAction> {
  return ActionMessage.is(message, ExportSvgAction.is);
}

async function saveSvgExport(
  svg: string | undefined,
  scope: SvgExportScope,
  clientId?: string,
  sourceUri?: string
): Promise<void> {
  const serializedSvg = typeof svg === "string" ? svg.trim() : undefined;
  if (!serializedSvg || !/<svg\b[^>]*>/i.test(serializedSvg)) {
    vscode.window.showErrorMessage("The INTERLIS GLSP diagram did not produce a valid SVG export.");
    return;
  }

  const source = resolveDiagramSourceUriForClient(clientId, sourceUri);
  const sourcePath = source?.scheme === "file" ? source.fsPath : source?.path;
  const sourceBaseName = sourcePath
    ? path.basename(sourcePath, path.extname(sourcePath))
    : "Model";
  const baseName = sourceBaseName || "Model";
  const filename = `${baseName}${scope === "visible" ? "-visible" : ""}.svg`;
  const defaultUri = source?.scheme === "file"
    ? vscode.Uri.file(path.join(path.dirname(source.fsPath), filename))
    : undefined;

  let target: vscode.Uri | undefined;
  try {
    const saveOptions: vscode.SaveDialogOptions = {
      filters: { SVG: ["svg"] },
      saveLabel: scope === "visible" ? "Export visible INTERLIS diagram" : "Export INTERLIS diagram",
      title: scope === "visible" ? "Export visible GLSP diagram as SVG" : "Export GLSP diagram as SVG"
    };
    if (defaultUri) {
      saveOptions.defaultUri = defaultUri;
    }
    target = await vscode.window.showSaveDialog(saveOptions);
  } catch (error: unknown) {
    vscode.window.showErrorMessage(`Could not open the SVG save dialog: ${formatError(error)}`);
    return;
  }

  if (!target) {
    return;
  }

  try {
    const content = ensureInkscapeNamespace(ensureWhiteSvgBackground(serializedSvg));
    await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(content));
    const location = target.scheme === "file" ? ` to ${target.fsPath}` : "";
    vscode.window.showInformationMessage(`INTERLIS GLSP diagram SVG saved${location}.`);
  } catch (error: unknown) {
    vscode.window.showErrorMessage(`Could not save the SVG export: ${formatError(error)}`);
  }
}

function formatError(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

function sendKickLayoutMessage(client: ConnectorClientLike): void {
  const panel = client.webviewEndpoint?.webviewPanel;
  if (!panel) {
    return;
  }
  sendKickLayoutMessageToPanel(panel);
}

function sendKickLayoutMessageToPanel(panel: vscode.WebviewPanel): void {
  for (const delayMs of POST_REFRESH_KICK_DELAYS_MS) {
    setTimeout(() => {
      void panel.webview.postMessage({ type: "interlis:kickLayout" });
    }, delayMs);
  }
}

function scheduleRefreshRetry(uri: vscode.Uri, source = "unknown"): void {
  const key = uri.toString();
  clearRefreshRetryTimers(uri);

  const timers: ReturnType<typeof setTimeout>[] = [];
  for (const delayMs of REFRESH_RETRY_DELAYS_MS) {
    const timer = setTimeout(() => {
      refreshDiagramByUri(uri, false, `${source}:retry+${delayMs}ms`);
    }, delayMs);
    timers.push(timer);
  }
  pendingRefreshRetryTimers.set(key, timers);
}

function clearRefreshRetryTimers(uri: vscode.Uri): void {
  const key = uri.toString();
  const retryTimers = pendingRefreshRetryTimers.get(key);
  if (!retryTimers) {
    return;
  }
  for (const timer of retryTimers) {
    clearTimeout(timer);
  }
  pendingRefreshRetryTimers.delete(key);
}

function scheduleStartupRecovery(
  clientId: string,
  uri: vscode.Uri,
  reason: DiagramLoadFailureReason | undefined
): void {
  const failureReason = reason ?? "startup-error";
  const attempt = startupRecoveryAttempts.get(clientId) ?? 0;
  const neverBecameReady = !everReadyDiagramClientIds.has(clientId);
  const shouldRecover = neverBecameReady || failureReason === "startup-error" || failureReason === "timeout";

  if (!shouldRecover) {
    return;
  }
  if (attempt >= STARTUP_RECOVERY_DELAYS_MS.length) {
    logDiagramDebug(`DIAGRAM_RECOVERY status=exhausted clientId=${clientId} uri=${uri.toString()} reason=${failureReason}`);
    return;
  }

  rememberPendingRefresh(uri, `startup-recovery:${failureReason}`);
  const existingTimer = startupRecoveryTimers.get(clientId);
  if (existingTimer) {
    clearTimeout(existingTimer);
  }

  const delayMs = STARTUP_RECOVERY_DELAYS_MS[attempt];
  startupRecoveryAttempts.set(clientId, attempt + 1);
  const timer = setTimeout(() => {
    startupRecoveryTimers.delete(clientId);
    void recoverDiagramClient(clientId, uri, attempt, failureReason);
  }, delayMs);
  startupRecoveryTimers.set(clientId, timer);
  logDiagramDebug(`DIAGRAM_RECOVERY status=scheduled clientId=${clientId} uri=${uri.toString()} reason=${failureReason} attempt=${attempt + 1} delayMs=${delayMs}`);
}

async function recoverDiagramClient(
  clientId: string,
  uri: vscode.Uri,
  attempt: number,
  reason: DiagramLoadFailureReason
): Promise<void> {
  const panel = findDiagramPanelByClientId(clientId);
  if (!panel) {
    logDiagramDebug(`DIAGRAM_RECOVERY status=aborted clientId=${clientId} uri=${uri.toString()} reason=no-panel`);
    return;
  }

  markDiagramClientNotReady(clientId, uri, `recovery-${attempt + 1}`);
  if (attempt === 0) {
    await panel.webview.postMessage({
      type: "interlis:recoverStartup",
      attempt: attempt + 1,
      reason
    } satisfies DiagramRecoverCommand);
  } else if (diagramExtensionUri) {
    const title = path.basename(uri.path || uri.fsPath || "model.ili");
    panel.title = `INTERLIS Diagram: ${title}`;
    panel.webview.html = createDiagramWebviewHtml(diagramExtensionUri, panel.webview, clientId, title);
  }

  sendKickLayoutMessageToPanel(panel);
  sendDiagramStatusToPanel(panel, uri);
  refreshDiagramByUri(uri, true, `startup-recovery:${reason}:attempt${attempt + 1}`);
}

function clearStartupRecovery(clientId: string): void {
  const timer = startupRecoveryTimers.get(clientId);
  if (timer) {
    clearTimeout(timer);
    startupRecoveryTimers.delete(clientId);
  }
  startupRecoveryAttempts.delete(clientId);
}

async function bindHostGlspTransportState(
  context: vscode.ExtensionContext,
  server: RecoverableGlspVscodeServer
): Promise<void> {
  const client = await server.glspClient;
  hostGlspClient = client;
  updateHostGlspTransportState(client.currentState, "startup");

  const stateListener = client.onCurrentStateChanged(state => {
    if (hostGlspClient !== client) {
      return;
    }
    updateHostGlspTransportState(state, "event");
  });
  context.subscriptions.push(stateListener);
  context.subscriptions.push(new vscode.Disposable(() => {
    if (hostGlspClient === client) {
      hostGlspClient = undefined;
      hostGlspClientState = ClientState.Initial;
    }
  }));
}

function updateHostGlspTransportState(state: ClientState, source: string): void {
  const previous = hostGlspClientState;
  hostGlspClientState = state;

  if (previous !== state) {
    logDiagramDebug(
      `DIAGRAM_TRANSPORT status=state-change source=${source} from=${describeHostGlspState(previous)} to=${describeHostGlspState(state)}`
    );
  } else {
    logDiagramDebug(
      `DIAGRAM_TRANSPORT status=state-confirmed source=${source} state=${describeHostGlspState(state)}`
    );
  }

  if (state === ClientState.ServerError || state === ClientState.StartFailed) {
    queueOpenDiagramRefreshes(`transport-${describeHostGlspState(state).toLowerCase()}`);
    scheduleGlspTransportReconnect(`state=${describeHostGlspState(state)}`);
  }

  if (previous !== ClientState.Running && state === ClientState.Running) {
    if (glspReconnectPromise) {
      logDiagramDebug("DIAGRAM_TRANSPORT status=running action=refresh-deferred reason=reconnect-in-progress");
    } else {
      flushAllPendingRefreshes("transport-running");
    }
  }
}

function queueOpenDiagramRefreshes(source: string): void {
  const clientMap = getConnectorClientMap();
  if (!clientMap) {
    return;
  }

  const queuedUris = new Set<string>();
  for (const client of clientMap.values()) {
    const uri = client.document?.uri;
    if (!uri) {
      continue;
    }

    const key = uri.toString();
    if (queuedUris.has(key)) {
      continue;
    }
    queuedUris.add(key);
    rememberPendingRefresh(uri, source);
  }

  if (queuedUris.size > 0) {
    logDiagramDebug(`DIAGRAM_REFRESH status=queued reason=transport-reconnect diagrams=${queuedUris.size}`);
  }
}

function scheduleGlspTransportReconnect(reason: string): void {
  if (glspTransportDisposed || !glspServer || glspReconnectPromise || glspReconnectTimer) {
    return;
  }

  const delayIndex = Math.min(glspReconnectAttempt, GLSP_RECONNECT_DELAYS_MS.length - 1);
  const delayMs = GLSP_RECONNECT_DELAYS_MS[delayIndex];
  glspReconnectTimer = setTimeout(() => {
    glspReconnectTimer = undefined;
    glspReconnectAttempt += 1;
    const promise = reconnectGlspTransport(glspReconnectAttempt, reason);
    glspReconnectPromise = promise;
    void promise;
  }, delayMs);

  logDiagramDebug(
    `DIAGRAM_TRANSPORT status=reconnect-scheduled reason=${reason} attempt=${glspReconnectAttempt + 1} delayMs=${delayMs}`
  );
}

async function reconnectGlspTransport(attempt: number, reason: string): Promise<void> {
  const server = glspServer;
  if (!server || glspTransportDisposed) {
    return;
  }

  let retry = false;
  logDiagramDebug(`DIAGRAM_TRANSPORT status=reconnect-start attempt=${attempt} reason=${reason}`);
  try {
    await server.start();
    await reinitializeOpenDiagramSessions(server);
    flushAllPendingRefreshes("transport-reconnected");
    glspReconnectAttempt = 0;
    logDiagramDebug("DIAGRAM_TRANSPORT status=reconnected action=refresh-dispatched");
  } catch (error: unknown) {
    retry = true;
    logDiagramDebug(
      `DIAGRAM_TRANSPORT status=reconnect-failed attempt=${attempt} message=${formatError(error)}`
    );
  } finally {
    glspReconnectPromise = undefined;
    if (retry && !glspTransportDisposed) {
      scheduleGlspTransportReconnect("retry-after-failure");
    }
  }
}

async function reinitializeOpenDiagramSessions(server: RecoverableGlspVscodeServer): Promise<void> {
  const clientMap = getConnectorClientMap();
  if (!clientMap) {
    return;
  }

  const client = await server.glspClient;
  for (const [clientId, diagramClient] of clientMap.entries()) {
    const webviewEndpoint = diagramClient.webviewEndpoint;
    const clientActionKinds = webviewEndpoint?.clientActions;
    if (!diagramClient.diagramType || !Array.isArray(clientActionKinds)) {
      logDiagramDebug(`DIAGRAM_SESSION status=skipped clientId=${clientId} reason=client-not-initialized`);
      continue;
    }

    try {
      await client.initializeClientSession({
        clientSessionId: clientId,
        diagramType: diagramClient.diagramType,
        clientActionKinds
      });
      logDiagramDebug(`DIAGRAM_SESSION status=reinitialized clientId=${clientId}`);
    } catch (error: unknown) {
      logDiagramDebug(
        `DIAGRAM_SESSION status=reinitialize-failed clientId=${clientId} message=${formatError(error)}`
      );
    }
  }
}

function clearGlspReconnectTimer(): void {
  if (glspReconnectTimer) {
    clearTimeout(glspReconnectTimer);
    glspReconnectTimer = undefined;
  }
}

function flushAllPendingRefreshes(trigger: string): void {
  for (const rawUri of pendingRefreshSources.keys()) {
    try {
      refreshDiagramByUri(vscode.Uri.parse(rawUri), false, trigger);
    } catch {
      // Ignore malformed URIs in pending refresh state.
    }
  }
}

function isHostGlspTransportReady(): boolean {
  return !!hostGlspClient && hostGlspClientState === ClientState.Running;
}

function describeHostGlspState(state: ClientState): string {
  return ClientState[state] ?? String(state);
}

function findDiagramPanelByClientId(clientId: string): vscode.WebviewPanel | undefined {
  const clientMap = getConnectorClientMap();
  const client = clientMap?.get(clientId);
  return client?.webviewEndpoint?.webviewPanel;
}

type ActiveDiagramClient = {
  clientId: string;
  client: ConnectorClientLike;
  panel: vscode.WebviewPanel;
};

function getReadyActiveDiagramClient(): ActiveDiagramClient | undefined {
  if (!glspConnector) {
    vscode.window.showWarningMessage("INTERLIS diagram editor is not ready.");
    return undefined;
  }

  const clientMap = getConnectorClientMap();
  if (!clientMap) {
    vscode.window.showWarningMessage("Open an INTERLIS diagram editor tab first.");
    return undefined;
  }

  const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
  const activeCustomUri = activeTab?.input instanceof vscode.TabInputCustom
    && activeTab.input.viewType === DIAGRAM_EDITOR_VIEW_TYPE
    ? activeTab.input.uri.toString()
    : undefined;

  const clients = Array.from(clientMap.entries())
    .map(([clientId, client]) => ({
      clientId,
      client,
      panel: client.webviewEndpoint?.webviewPanel
    }))
    .filter((entry): entry is ActiveDiagramClient => !!entry.panel);

  const activeClient = (activeCustomUri
    ? clients.find(entry => entry.client.document?.uri?.toString() === activeCustomUri && entry.panel.visible)
    : undefined)
    ?? clients.find(entry => entry.panel.active);

  if (!activeClient) {
    vscode.window.showWarningMessage("Open an INTERLIS diagram editor tab first.");
    return undefined;
  }

  if (!readyDiagramClientIds.has(activeClient.clientId)) {
    vscode.window.showWarningMessage("The INTERLIS diagram is not ready yet. Save the file or refresh the diagram.");
    return undefined;
  }

  return activeClient;
}

function updateDiagramCompileStatus(uri: vscode.Uri, success: boolean, blankSource: boolean): void {
  const key = uri.toString();
  if (success) {
    diagramStatusByUri.delete(key);
  } else if (blankSource) {
    diagramStatusByUri.set(key, {
      type: "interlis:diagramStatus",
      kind: "warning",
      title: BLANK_SOURCE_STATUS_TITLE,
      detail: BLANK_SOURCE_STATUS_DETAIL
    });
  } else {
    diagramStatusByUri.set(key, {
      type: "interlis:diagramStatus",
      kind: "warning",
      title: "Last valid diagram snapshot shown",
      detail: "The latest saved model did not compile. Fix the errors and save again to refresh the diagram."
    });
  }
  sendDiagramStatusToUri(uri);
}

export async function reconcileOpenDiagramAfterCompile(uri: vscode.Uri, success: boolean): Promise<boolean> {
  const blankSource = await isBlankInterlisSource(uri);
  const wasSuppressed = suppressedAutoOpenUris.has(uri.toString());
  updateDiagramCompileStatus(uri, success, blankSource);

  if (success) {
    const opened = await maybeAutoOpenSuppressedDiagram(uri, wasSuppressed);
    suppressedAutoOpenUris.delete(uri.toString());
    if (opened) {
      return true;
    }
    return refreshDiagramByUri(uri, true, "compileFinished:success");
  }

  if (blankSource && !isDiagramTabAlreadyOpen(uri)) {
    return false;
  }
  return refreshDiagramByUri(uri, true, blankSource ? "compileFinished:blank" : "compileFinished:failure");
}

function sendDiagramStatusToUri(uri: vscode.Uri): void {
  for (const { clientId } of findDiagramClients(uri)) {
    sendDiagramStatusToClient(clientId, uri);
  }
}

function sendDiagramStatusToClient(clientId: string, uri: vscode.Uri): void {
  const panel = findDiagramPanelByClientId(clientId);
  if (!panel) {
    return;
  }
  sendDiagramStatusToPanel(panel, uri);
}

function sendDiagramStatusToPanel(panel: vscode.WebviewPanel, uri: vscode.Uri): void {
  const status = diagramStatusByUri.get(uri.toString());
  void panel.webview.postMessage(status ?? ({ type: "interlis:diagramStatus", clear: true } satisfies DiagramStatusCommand));
}

async function maybeAutoOpenSuppressedDiagram(uri: vscode.Uri, wasSuppressed: boolean): Promise<boolean> {
  if (!wasSuppressed || !isDiagramAutoOpenEnabled()) {
    return false;
  }

  const activeEditor = vscode.window.activeTextEditor;
  if (!activeEditor || !isInterlisFileDocument(activeEditor.document) || activeEditor.document.uri.toString() !== uri.toString()) {
    return false;
  }
  if (isBlankInterlisDocument(activeEditor.document)) {
    return false;
  }
  if (isDiagramTabAlreadyOpen(uri)) {
    autoOpenedDiagramUris.add(uri.toString());
    return false;
  }

  await openInterlisDiagramBeside(uri, true);
  autoOpenedDiagramUris.add(uri.toString());
  return true;
}

type ConnectorClientLike = {
  clientId: string;
  diagramType?: string;
  document?: { uri?: vscode.Uri };
  webviewEndpoint?: {
    webviewPanel?: vscode.WebviewPanel;
    clientActions?: string[];
    serverActions?: string[];
  };
};

function logDiagramDebug(message: string): void {
  diagramDebugLogger?.(message);
}

async function isBlankInterlisSource(uri: vscode.Uri): Promise<boolean> {
  const openDocument = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
  if (openDocument && isInterlisFileDocument(openDocument)) {
    return isBlankInterlisDocument(openDocument);
  }

  try {
    const bytes = await vscode.workspace.fs.readFile(uri);
    return isBlankInterlisText(Buffer.from(bytes).toString("utf8"));
  } catch {
    return false;
  }
}

function resolveInterlisSourceUri(resource?: unknown): vscode.Uri | undefined {
  if (resource instanceof vscode.Uri && isInterlisFileUri(resource)) {
    return resource;
  }

  const editor = vscode.window.activeTextEditor;
  if (editor && isInterlisFileDocument(editor.document)) {
    return editor.document.uri;
  }

  const activeTab = vscode.window.tabGroups.activeTabGroup.activeTab;
  if (activeTab?.input instanceof vscode.TabInputText && isInterlisFileUri(activeTab.input.uri)) {
    return activeTab.input.uri;
  }
  if (activeTab?.input instanceof vscode.TabInputCustom && isInterlisFileUri(activeTab.input.uri)) {
    return activeTab.input.uri;
  }

  for (const visibleEditor of vscode.window.visibleTextEditors) {
    if (isInterlisFileDocument(visibleEditor.document)) {
      return visibleEditor.document.uri;
    }
  }

  return lastInterlisSourceUri && isInterlisFileUri(lastInterlisSourceUri)
    ? lastInterlisSourceUri
    : undefined;
}

function isInterlisFileDocument(document: vscode.TextDocument): boolean {
  return document.languageId === "interlis" && isInterlisFileUri(document.uri);
}

function isBlankInterlisDocument(document: vscode.TextDocument): boolean {
  return isBlankInterlisText(document.getText());
}

function isBlankInterlisText(text: string | undefined): boolean {
  return !text || text.trim().length === 0;
}

function isInterlisFileUri(uri: vscode.Uri): boolean {
  return uri.scheme === "file" && uri.fsPath.toLowerCase().endsWith(".ili");
}

function normalizePath(value: string): string {
  return value.replace(/^\/+/, "");
}

function normalizeProtocol(value: string | undefined): "ws" | "wss" {
  return value === "wss" ? "wss" : "ws";
}

function validateEndpoint(endpoint: GlspEndpoint | undefined): asserts endpoint is GlspEndpoint {
  if (!endpoint) {
    throw new Error("Missing GLSP endpoint response.");
  }
  if (!endpoint.host || endpoint.host.trim().length === 0) {
    throw new Error("GLSP endpoint host is missing.");
  }
  if (!Number.isFinite(endpoint.port) || endpoint.port <= 0) {
    throw new Error(`Invalid GLSP endpoint port: ${String(endpoint.port)}`);
  }
  if (!endpoint.path || endpoint.path.trim().length === 0) {
    throw new Error("GLSP endpoint path is missing.");
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function createNonce(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let value = "";
  for (let i = 0; i < 16; i++) {
    value += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return value;
}

function createDiagramWebviewHtml(
  extensionUri: vscode.Uri,
  webview: vscode.Webview,
  clientId: string,
  title: string
): string {
  const nonce = createNonce();
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "dist", "glspWebview.js"));

  const stylesheetUris = [
    vscode.Uri.joinPath(extensionUri, "dist", "glspWebview.css")
  ].map(uri => webview.asWebviewUri(uri));

  const links = stylesheetUris
    .map(uri => `<link rel="stylesheet" href="${uri}" />`)
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
  <title>INTERLIS Diagram</title>
  ${links}
  <style>
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: #ffffff;
      color: #1f2733;
      font-family: "Segoe UI", -apple-system, BlinkMacSystemFont, sans-serif;
    }
    .interlis-shell {
      width: 100%;
      height: 100%;
      display: grid;
      grid-template-rows: auto 1fr;
      background: #ffffff;
    }
    .interlis-header {
      padding: 9px 12px;
      border-bottom: 1px solid #d6deec;
      background: #edf2fb;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.01em;
      color: #263247;
      white-space: nowrap;
      text-overflow: ellipsis;
      overflow: hidden;
    }
    .interlis-diagram {
      width: 100%;
      height: 100%;
      display: flex;
      position: relative;
      overflow: hidden;
      min-height: 0;
      min-width: 0;
      background: #ffffff;
    }
    #${clientId}_container {
      display: flex;
      position: relative;
      overflow: hidden;
      min-width: 0;
      min-height: 0;
    }
    #${clientId}_container > #${clientId} {
      display: flex;
      flex: 1 1 auto;
      width: 100%;
      height: 100%;
      min-width: 0;
      min-height: 0;
      position: relative;
    }
    #${clientId}_container > #${clientId} > svg.sprotty-graph {
      display: block;
      flex: 1 1 auto;
      width: 100%;
      height: 100%;
      min-width: 0;
      min-height: 0;
    }
    #${clientId}_container > #${clientId},
    #${clientId}_container > #${clientId} > svg.sprotty-graph,
    #${clientId}_container .sprotty-graph {
      background: #ffffff !important;
    }
    .interlis-diagram-status {
      position: absolute;
      inset: 16px;
      display: none;
      align-items: center;
      justify-content: center;
      pointer-events: none;
      z-index: 30;
    }
    .interlis-diagram-status.is-visible {
      display: flex;
    }
    .interlis-diagram-status-card {
      max-width: 420px;
      padding: 14px 16px;
      border: 1px solid #d7deeb;
      border-radius: 10px;
      background: rgba(255, 255, 255, 0.96);
      box-shadow: 0 12px 28px rgba(35, 50, 79, 0.16);
      color: #243147;
      line-height: 1.45;
    }
    .interlis-diagram-status[data-state="warning"] .interlis-diagram-status-card {
      border-color: #d4b35d;
      background: rgba(255, 249, 232, 0.97);
    }
    .interlis-diagram-status[data-state="error"] .interlis-diagram-status-card {
      border-color: #d16a6a;
      background: rgba(255, 244, 244, 0.97);
    }
    .interlis-diagram-status-title {
      font-size: 13px;
      font-weight: 700;
      color: #243147;
    }
    .interlis-diagram-status[data-state="warning"] .interlis-diagram-status-title {
      color: #755212;
    }
    .interlis-diagram-status[data-state="error"] .interlis-diagram-status-title {
      color: #8a2a2a;
    }
    .interlis-diagram-status-detail {
      margin-top: 6px;
      font-size: 12px;
      color: #425167;
    }
    .interlis-diagram-banner {
      position: absolute;
      top: 12px;
      right: 12px;
      display: none;
      max-width: min(420px, calc(100% - 24px));
      padding: 10px 12px;
      border: 1px solid #d7deeb;
      border-radius: 10px;
      background: rgba(255, 255, 255, 0.94);
      box-shadow: 0 8px 24px rgba(35, 50, 79, 0.12);
      pointer-events: none;
      z-index: 28;
    }
    .interlis-diagram-banner.is-visible {
      display: block;
    }
    .interlis-diagram-banner[data-state="warning"] {
      border-color: #d4b35d;
      background: rgba(255, 249, 232, 0.96);
    }
    .interlis-diagram-banner[data-state="error"] {
      border-color: #d16a6a;
      background: rgba(255, 244, 244, 0.96);
    }
    .interlis-diagram-banner-title {
      font-size: 12px;
      font-weight: 700;
      color: #243147;
    }
    .interlis-diagram-banner[data-state="warning"] .interlis-diagram-banner-title {
      color: #755212;
    }
    .interlis-diagram-banner[data-state="error"] .interlis-diagram-banner-title {
      color: #8a2a2a;
    }
    .interlis-diagram-banner-detail {
      margin-top: 4px;
      font-size: 11px;
      line-height: 1.4;
      color: #425167;
    }
    .interlis-container > path.sprotty-node,
    .interlis-container > rect.sprotty-node {
      fill: #e9f0ff;
      stroke: #6b86ba;
      stroke-width: 1.25;
    }
    .interlis-container-root > path.sprotty-node,
    .interlis-container-root > rect.sprotty-node {
      fill: #f2f4f8;
      stroke: #8d97aa;
      stroke-dasharray: 6 5;
    }
    .interlis-container-title {
      font-size: 13px;
      font-weight: 700;
      fill: #263247;
      pointer-events: none;
    }
    .interlis-class > path.sprotty-node,
    .interlis-class > rect.sprotty-node {
      fill: #ffffff;
      stroke: #708299;
      stroke-width: 1.2;
    }
    .interlis-class-muted-abstract > path.sprotty-node,
    .interlis-class-muted-abstract > rect.sprotty-node {
      fill: #f3f3f3;
      stroke: #d6d6d6;
    }
    .interlis-class-title {
      font-size: 12px;
      font-weight: 700;
      fill: #182234;
      pointer-events: none;
    }
    .interlis-class-stereotype {
      font-size: 10px;
      font-weight: 600;
      fill: #3c5b89;
      pointer-events: none;
    }
    .interlis-class-attribute,
    .interlis-class-method {
      font-size: 10px;
      fill: #2a3a50;
      pointer-events: none;
    }
    .interlis-class-attribute-inherited {
      font-style: italic;
    }
    .interlis-class-muted-abstract .interlis-class-title,
    .interlis-class-muted-abstract .interlis-class-stereotype,
    .interlis-class-muted-abstract .interlis-class-attribute,
    .interlis-class-muted-abstract .interlis-class-method {
      fill: #a6a6a6;
    }
    text.interlis-container-title,
    text.interlis-class-title,
    text.interlis-class-stereotype,
    text.interlis-class-attribute,
    text.interlis-class-method,
    text.interlis-error-title,
    text.interlis-error-message,
    text.interlis-error-source {
      text-anchor: start;
    }
    .interlis-edge-association > path {
      stroke: #2c7f6d;
      stroke-width: 1.45;
      fill: none;
    }
    .interlis-edge-inheritance > path {
      stroke: #6b58c9;
      stroke-width: 1.55;
      stroke-dasharray: none;
      fill: none;
    }
    .interlis-edge-inheritance > path.interlis-inheritance-arrow {
      fill: none;
      stroke: #6b58c9;
      stroke-width: 1.55;
      stroke-linejoin: miter;
    }
    .interlis-edge-label,
    .interlis-edge-cardinality {
      font-size: 10px;
      font-weight: 600;
      fill: #33465f;
      pointer-events: none;
    }
    .interlis-error > path.sprotty-node,
    .interlis-error > rect.sprotty-node {
      fill: #fff5f5;
      stroke: #d25f5f;
      stroke-width: 1.4;
    }
    .interlis-error-title {
      font-size: 13px;
      font-weight: 700;
      fill: #8d1d1d;
    }
    .interlis-error-message,
    .interlis-error-source {
      font-size: 11px;
      fill: #572727;
    }
  </style>
</head>
<body>
  <div class="interlis-shell">
    <div class="interlis-header">INTERLIS GLSP Diagram: ${escapeHtml(title)}</div>
    <div class="interlis-diagram" id="${clientId}_container"></div>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
  <script nonce="${nonce}">
    (() => {
      const containerId = "${clientId}_container";
      const kickLayout = () => {
        const container = document.getElementById(containerId);
        if (container) {
          container.classList.add("mouse-enter");
          container.classList.remove("mouse-leave");
        }
        try {
          window.dispatchEvent(new FocusEvent("focus"));
        } catch {
          window.dispatchEvent(new Event("focus"));
        }
        window.dispatchEvent(new Event("resize"));
      };

      [0, 40, 120, 300, 700, 1200].forEach(delayMs => setTimeout(kickLayout, delayMs));
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) {
          kickLayout();
        }
      });
      window.addEventListener("message", event => {
        if (event?.data?.type === "interlis:kickLayout") {
          [0, 50, 140, 320].forEach(delayMs => setTimeout(kickLayout, delayMs));
        }
      });
    })();
  </script>
</body>
</html>`;
}
