package ch.so.agi.lsp.interlis.server;

import com.google.gson.*;
import ch.so.agi.lsp.interlis.diagram.UmlAttributeMode;
import java.util.*;
import java.util.stream.Collectors;

public class ClientSettings {
    /** Comma-separated string as received from the client (raw). */
    private String modelRepositories = "";

    /** Whether repository discovery should silence ili2c stdout logging. */
    private boolean suppressRepositoryLogs = true;

    /** Requested ELK edge routing (for example ORTHOGONAL/POLYLINE/SPLINES). */
    private String edgeRouting = "";

    /** How UML diagrams should render attributes and enumeration values. */
    private UmlAttributeMode umlAttributeMode = UmlAttributeMode.DEFAULT;

    /** Whether abstract classes/structures in UML outputs should be visually toned down. */
    private boolean umlDeemphasizeAbstractTypes = true;

    /** Whether association role names should be rendered in UML diagrams. */
    private boolean umlShowAssociationNames = true;

    /** Whether association role cardinalities should be rendered in UML diagrams. */
    private boolean umlShowRoleCardinalities = true;

    /** Whether values of inline enumerations declared directly on attributes should be rendered. */
    private boolean umlShowLocalEnumerationValues = true;

    /** Parsed, trimmed list (derived from modelRepositories). */
    public List<String> getModelRepositoriesList() {
        if (modelRepositories == null || modelRepositories.isBlank()) return List.of();
        return Arrays.stream(modelRepositories.split(","))
                .map(String::trim)
                .filter(s -> !s.isEmpty())
                .collect(Collectors.toUnmodifiableList());
    }

    public String getModelRepositories() {
        return modelRepositories;
    }

    public void setModelRepositories(String v) {
        this.modelRepositories = v != null ? v : "";
    }

    public boolean isSuppressRepositoryLogs() {
        return suppressRepositoryLogs;
    }

    public void setSuppressRepositoryLogs(boolean suppressRepositoryLogs) {
        this.suppressRepositoryLogs = suppressRepositoryLogs;
    }

    public String getEdgeRouting() {
        return edgeRouting;
    }

    public void setEdgeRouting(String edgeRouting) {
        this.edgeRouting = edgeRouting != null ? edgeRouting.trim() : "";
    }

    public boolean isUmlShowAssociationNames() {
        return umlShowAssociationNames;
    }

    public void setUmlShowAssociationNames(boolean showAssociationNames) {
        this.umlShowAssociationNames = showAssociationNames;
    }

    public boolean isUmlShowRoleCardinalities() {
        return umlShowRoleCardinalities;
    }

    public void setUmlShowRoleCardinalities(boolean showRoleCardinalities) {
        this.umlShowRoleCardinalities = showRoleCardinalities;
    }

    public boolean isUmlShowLocalEnumerationValues() {
        return umlShowLocalEnumerationValues;
    }

    public void setUmlShowLocalEnumerationValues(boolean showLocalEnumerationValues) {
        this.umlShowLocalEnumerationValues = showLocalEnumerationValues;
    }

    public UmlAttributeMode getUmlAttributeMode() {
        return umlAttributeMode;
    }

    public void setUmlAttributeMode(String umlAttributeMode) {
        this.umlAttributeMode = UmlAttributeMode.from(umlAttributeMode);
    }

    public boolean isUmlDeemphasizeAbstractTypes() {
        return umlDeemphasizeAbstractTypes;
    }

    public void setUmlDeemphasizeAbstractTypes(boolean umlDeemphasizeAbstractTypes) {
        this.umlDeemphasizeAbstractTypes = umlDeemphasizeAbstractTypes;
    }

    @Override public String toString() {
        return "ClientSettings{modelRepositories='" + modelRepositories
                + "', suppressRepositoryLogs=" + suppressRepositoryLogs
                + ", edgeRouting='" + edgeRouting + '\''
                + ", umlAttributeMode=" + umlAttributeMode
                + ", umlDeemphasizeAbstractTypes=" + umlDeemphasizeAbstractTypes
                + ", umlShowAssociationNames=" + umlShowAssociationNames
                + ", umlShowRoleCardinalities=" + umlShowRoleCardinalities
                + ", umlShowLocalEnumerationValues=" + umlShowLocalEnumerationValues
                + '}';
    }

    /** Build from initOptions or didChangeConfiguration payloads. */
    public static ClientSettings from(Object any) {
        ClientSettings s = new ClientSettings();
        if (any == null) return s;

        // ---- Map payloads (common with vscode-languageclient) ----
        if (any instanceof Map<?, ?> top) {
            applyMapPayload(s, top);
            return s;
        }

        // ---- JSON payloads (Gson) ----
        try {
            JsonElement je = (any instanceof JsonElement) ? (JsonElement) any : JsonParser.parseString(any.toString());
            if (je.isJsonObject()) {
                applyJsonPayload(s, je.getAsJsonObject());
            }
        } catch (Exception ignore) { /* leave defaults */ }

        return s;
    }

    private static void applyMapPayload(ClientSettings target, Map<?, ?> top) {
        Map<?, ?> section = nestedSection(top);

        String modelRepositories = asString(firstNonNull(
                readMapPath(section, "modelRepositories"),
                top.get("interlisLsp.modelRepositories")));
        if (modelRepositories != null) {
            target.setModelRepositories(modelRepositories);
        }

        Boolean suppressRepositoryLogs = asBoolean(firstNonNull(
                readMapPath(section, "suppressRepositoryLogs"),
                top.get("interlisLsp.suppressRepositoryLogs")));
        if (suppressRepositoryLogs != null) {
            target.setSuppressRepositoryLogs(suppressRepositoryLogs);
        }

        String edgeRouting = asString(firstNonNull(
                readMapPath(section, "diagram", "layout", "edgeRouting"),
                readMapPath(section, "diagram.layout.edgeRouting"),
                top.get("interlisLsp.diagram.layout.edgeRouting")));
        if (edgeRouting != null) {
            target.setEdgeRouting(edgeRouting);
        }

        String umlAttributeMode = asString(firstNonNull(
                readMapPath(section, "uml", "attributeMode"),
                readMapPath(section, "uml.attributeMode"),
                top.get("interlisLsp.uml.attributeMode")));
        if (umlAttributeMode != null) {
            target.setUmlAttributeMode(umlAttributeMode);
        }

        Boolean umlDeemphasizeAbstractTypes = asBoolean(firstNonNull(
                readMapPath(section, "uml", "deemphasizeAbstractTypes"),
                readMapPath(section, "uml.deemphasizeAbstractTypes"),
                top.get("interlisLsp.uml.deemphasizeAbstractTypes")));
        if (umlDeemphasizeAbstractTypes != null) {
            target.setUmlDeemphasizeAbstractTypes(umlDeemphasizeAbstractTypes);
        }

        Boolean showAssociationNames = asBoolean(firstNonNull(
                readMapPath(section, "uml", "showAssociationNames"),
                readMapPath(section, "uml.showAssociationNames"),
                top.get("interlisLsp.uml.showAssociationNames")));
        if (showAssociationNames != null) {
            target.setUmlShowAssociationNames(showAssociationNames);
        }

        Boolean showRoleCardinalities = asBoolean(firstNonNull(
                readMapPath(section, "uml", "showRoleCardinalities"),
                readMapPath(section, "uml.showRoleCardinalities"),
                top.get("interlisLsp.uml.showRoleCardinalities")));
        if (showRoleCardinalities != null) {
            target.setUmlShowRoleCardinalities(showRoleCardinalities);
        }

        Boolean showLocalEnumerationValues = asBoolean(firstNonNull(
                readMapPath(section, "uml", "showLocalEnumerationValues"),
                readMapPath(section, "uml.showLocalEnumerationValues"),
                top.get("interlisLsp.uml.showLocalEnumerationValues")));
        if (showLocalEnumerationValues != null) {
            target.setUmlShowLocalEnumerationValues(showLocalEnumerationValues);
        }
    }

    private static void applyJsonPayload(ClientSettings target, JsonObject top) {
        JsonObject section = nestedSection(top);

        String modelRepositories = asString(firstNonNull(
                readJsonPath(section, "modelRepositories"),
                top.get("interlisLsp.modelRepositories")));
        if (modelRepositories != null) {
            target.setModelRepositories(modelRepositories);
        }

        Boolean suppressRepositoryLogs = asBoolean(firstNonNull(
                readJsonPath(section, "suppressRepositoryLogs"),
                top.get("interlisLsp.suppressRepositoryLogs")));
        if (suppressRepositoryLogs != null) {
            target.setSuppressRepositoryLogs(suppressRepositoryLogs);
        }

        String edgeRouting = asString(firstNonNull(
                readJsonPath(section, "diagram", "layout", "edgeRouting"),
                readJsonPath(section, "diagram.layout.edgeRouting"),
                top.get("interlisLsp.diagram.layout.edgeRouting")));
        if (edgeRouting != null) {
            target.setEdgeRouting(edgeRouting);
        }

        String umlAttributeMode = asString(firstNonNull(
                readJsonPath(section, "uml", "attributeMode"),
                readJsonPath(section, "uml.attributeMode"),
                top.get("interlisLsp.uml.attributeMode")));
        if (umlAttributeMode != null) {
            target.setUmlAttributeMode(umlAttributeMode);
        }

        Boolean umlDeemphasizeAbstractTypes = asBoolean(firstNonNull(
                readJsonPath(section, "uml", "deemphasizeAbstractTypes"),
                readJsonPath(section, "uml.deemphasizeAbstractTypes"),
                top.get("interlisLsp.uml.deemphasizeAbstractTypes")));
        if (umlDeemphasizeAbstractTypes != null) {
            target.setUmlDeemphasizeAbstractTypes(umlDeemphasizeAbstractTypes);
        }

        Boolean showAssociationNames = asBoolean(firstNonNull(
                readJsonPath(section, "uml", "showAssociationNames"),
                readJsonPath(section, "uml.showAssociationNames"),
                top.get("interlisLsp.uml.showAssociationNames")));
        if (showAssociationNames != null) {
            target.setUmlShowAssociationNames(showAssociationNames);
        }

        Boolean showRoleCardinalities = asBoolean(firstNonNull(
                readJsonPath(section, "uml", "showRoleCardinalities"),
                readJsonPath(section, "uml.showRoleCardinalities"),
                top.get("interlisLsp.uml.showRoleCardinalities")));
        if (showRoleCardinalities != null) {
            target.setUmlShowRoleCardinalities(showRoleCardinalities);
        }

        Boolean showLocalEnumerationValues = asBoolean(firstNonNull(
                readJsonPath(section, "uml", "showLocalEnumerationValues"),
                readJsonPath(section, "uml.showLocalEnumerationValues"),
                top.get("interlisLsp.uml.showLocalEnumerationValues")));
        if (showLocalEnumerationValues != null) {
            target.setUmlShowLocalEnumerationValues(showLocalEnumerationValues);
        }
    }

    private static Map<?, ?> nestedSection(Map<?, ?> top) {
        Object section = top.get("interlisLsp");
        return section instanceof Map<?, ?> map ? map : top;
    }

    private static JsonObject nestedSection(JsonObject top) {
        JsonElement section = top.get("interlisLsp");
        return section != null && section.isJsonObject() ? section.getAsJsonObject() : top;
    }

    private static Object readMapPath(Map<?, ?> map, String... path) {
        Object current = map;
        for (String segment : path) {
            if (!(current instanceof Map<?, ?> m)) {
                return null;
            }
            current = m.get(segment);
        }
        return current;
    }

    private static JsonElement readJsonPath(JsonObject obj, String... path) {
        JsonElement current = obj;
        for (String segment : path) {
            if (current == null || !current.isJsonObject()) {
                return null;
            }
            current = current.getAsJsonObject().get(segment);
        }
        return current;
    }

    private static Object firstNonNull(Object... values) {
        if (values == null) {
            return null;
        }
        for (Object value : values) {
            if (value != null && !(value instanceof JsonNull)) {
                return value;
            }
        }
        return null;
    }

    private static String asString(Object value) {
        if (value == null || value instanceof JsonNull) {
            return null;
        }
        if (value instanceof JsonPrimitive primitive && primitive.isString()) {
            return primitive.getAsString();
        }
        if (value instanceof JsonPrimitive primitive && primitive.isNumber()) {
            return primitive.getAsString();
        }
        if (value instanceof JsonPrimitive primitive && primitive.isBoolean()) {
            return Boolean.toString(primitive.getAsBoolean());
        }
        if (value instanceof String s) {
            return s;
        }
        return String.valueOf(value);
    }

    private static Boolean asBoolean(Object value) {
        if (value == null || value instanceof JsonNull) {
            return null;
        }
        if (value instanceof Boolean b) {
            return b;
        }
        if (value instanceof Number n) {
            return n.intValue() != 0;
        }
        if (value instanceof JsonPrimitive primitive && primitive.isBoolean()) {
            return primitive.getAsBoolean();
        }
        if (value instanceof JsonPrimitive primitive && primitive.isNumber()) {
            return primitive.getAsInt() != 0;
        }

        String asString = asString(value);
        if (asString == null) {
            return null;
        }
        String normalized = asString.trim().toLowerCase(Locale.ROOT);
        if (normalized.isEmpty()) {
            return null;
        }
        if ("1".equals(normalized)) {
            return true;
        }
        if ("0".equals(normalized)) {
            return false;
        }
        if ("true".equals(normalized)) {
            return true;
        }
        if ("false".equals(normalized)) {
            return false;
        }
        return null;
    }
}
