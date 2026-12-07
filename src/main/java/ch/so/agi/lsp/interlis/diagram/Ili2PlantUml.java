package ch.so.agi.lsp.interlis.diagram;

import java.util.ArrayList;
import java.util.List;
import java.util.Objects;

import ch.interlis.ili2c.metamodel.TransferDescription;
import ch.so.agi.lsp.interlis.diagram.InterlisUmlDiagram.Assoc;
import ch.so.agi.lsp.interlis.diagram.InterlisUmlDiagram.AttributeLine;
import ch.so.agi.lsp.interlis.diagram.InterlisUmlDiagram.Diagram;
import ch.so.agi.lsp.interlis.diagram.InterlisUmlDiagram.Inheritance;
import ch.so.agi.lsp.interlis.diagram.InterlisUmlDiagram.Namespace;
import ch.so.agi.lsp.interlis.diagram.InterlisUmlDiagram.Node;

public final class Ili2PlantUml {
    private static final String ABSTRACT_STEREOTYPE = "Abstract";

    private Ili2PlantUml() {
    }

    /** Returns the PlantUML source for the given TransferDescription. */
    public static String renderSource(TransferDescription td) {
        return renderSource(td, StaticUmlRenderOptions.defaults());
    }

    /** Returns the PlantUML source for the given TransferDescription and attribute mode. */
    public static String renderSource(TransferDescription td, UmlAttributeMode attributeMode) {
        return renderSource(td, StaticUmlRenderOptions.withAttributeMode(attributeMode));
    }

    /** Returns the PlantUML source for the given TransferDescription and render options. */
    public static String renderSource(TransferDescription td, StaticUmlRenderOptions renderOptions) {
        Objects.requireNonNull(td, "TransferDescription is null");
        StaticUmlRenderOptions options = renderOptions != null ? renderOptions : StaticUmlRenderOptions.defaults();
        Diagram diagram = InterlisUmlDiagram.build(td, options);
        return new PlantRenderer(options).render(diagram);
    }

    static final class PlantRenderer {
        private final StaticUmlRenderOptions renderOptions;

        PlantRenderer(StaticUmlRenderOptions renderOptions) {
            this.renderOptions = renderOptions != null ? renderOptions : StaticUmlRenderOptions.defaults();
        }

        String render(Diagram d) {
            StringBuilder sb = new StringBuilder(4_096);
            sb.append("@startuml\n");
            sb.append("!pragma layout smetana\n");
            sb.append("skinparam packageStyle rectangle\n");
            sb.append("skinparam classAttributeIconSize 0\n");
            sb.append("skinparam monochrome false\n");
            sb.append("skinparam shadowing false\n\n");
            if (renderOptions.getAttributeMode() == UmlAttributeMode.OWN_AND_INHERITED_EMPTY_ABSTRACT) {
                sb.append("hide empty members\n\n");
            }
            appendAbstractStyling(sb, d);

            d.namespaces.values().forEach(ns -> {
                if (ns.label.equals("<root>")) {
                    return;
                }
                sb.append("package \"").append(escape(ns.label)).append("\" as ").append(nsId(ns.label)).append(" {\n");
                for (String fqn : ns.nodeOrder) {
                    Node n = d.nodes.get(fqn);
                    printNode(sb, n, "  ");
                }
                sb.append("}\n\n");
            });

            Namespace root = d.namespaces.get("<root>");
            if (root != null) {
                for (String fqn : root.nodeOrder) {
                    Node n = d.nodes.get(fqn);
                    printNode(sb, n, "");
                    sb.append("\n");
                }
            }

            for (Inheritance i : d.inheritances) {
                sb.append(id(i.subFqn)).append(" --|> ").append(id(i.supFqn)).append("\n");
            }
            if (!d.inheritances.isEmpty()) {
                sb.append("\n");
            }

            for (Assoc a : d.assocs) {
                sb.append(id(a.leftFqn));
                if (renderOptions.isShowRoleCardinalities()) {
                    sb.append(" \"").append(escape(a.leftCard)).append("\"");
                }
                sb.append(" -- ");
                if (renderOptions.isShowRoleCardinalities()) {
                    sb.append("\"").append(escape(a.rightCard)).append("\" ");
                }
                sb.append(id(a.rightFqn));
                if (renderOptions.isShowAssociationNames() && a.label != null && !a.label.isEmpty()) {
                    sb.append(" : ").append(escape(a.label));
                }
                sb.append("\n");
            }

            sb.append("@enduml\n");
            return sb.toString();
        }

        private void printNode(StringBuilder sb, Node n, String indent) {
            String keyword = keywordFor(n);
            sb.append(indent).append(keyword).append(" ").append(id(n.fqn)).append(" as \"")
                    .append(escape(n.displayName)).append("\"").append(declarationStereotype(n)).append(" {")
                    .append("\n");

            for (String stereo : stereotypesFor(n)) {
                sb.append(indent).append("  <<").append(escape(stereo)).append(">>\n");
            }
            for (AttributeLine attribute : n.attributes) {
                if (attribute.italic()) {
                    for (String line : attribute.text().split("\\R", -1)) {
                        sb.append(indent).append("  {field} <i>").append(escape(line)).append("</i>\n");
                    }
                } else {
                    sb.append(indent).append("  ").append(escape(attribute.text())).append('\n');
                }
            }
            for (String method : n.methods) {
                sb.append(indent).append("  ").append(escape(method)).append("\n");
            }
            sb.append(indent).append("}\n");
        }

        private List<String> stereotypesFor(Node n) {
            List<String> filtered = new ArrayList<>();
            for (String stereo : n.stereotypes) {
                if ("Structure".equalsIgnoreCase(stereo) || "Enumeration".equalsIgnoreCase(stereo)
                        || "Abstract".equalsIgnoreCase(stereo)) {
                    continue; // handled via keyword
                }
                filtered.add(stereo);
            }
            return filtered;
        }

        private String keywordFor(Node n) {
            if (n.stereotypes.contains("Enumeration")) {
                return "enum";
            }
            if (n.stereotypes.contains("Structure")) {
                return "struct";
            }
            return "class";
        }

        private void appendAbstractStyling(StringBuilder sb, Diagram d) {
            boolean hasMutedAbstractType = d.nodes.values().stream()
                    .anyMatch(node -> StaticUmlRenderOptions.isMutedAbstractType(node, renderOptions));
            if (!hasMutedAbstractType) {
                return;
            }
            sb.append("skinparam class<<").append(ABSTRACT_STEREOTYPE).append(">> {\n");
            sb.append("BackgroundColor ").append(StaticUmlRenderOptions.MUTED_ABSTRACT_FILL_COLOR).append("\n");
            sb.append("BorderColor ").append(StaticUmlRenderOptions.MUTED_ABSTRACT_BORDER_COLOR).append("\n");
            sb.append("FontColor ").append(StaticUmlRenderOptions.MUTED_ABSTRACT_TEXT_COLOR).append("\n");
            sb.append("StereotypeFontColor ").append(StaticUmlRenderOptions.MUTED_ABSTRACT_TEXT_COLOR).append("\n");
            sb.append("}\n\n");
        }

        private String declarationStereotype(Node node) {
            if (!node.stereotypes.contains(ABSTRACT_STEREOTYPE)) {
                return "";
            }
            return " <<" + ABSTRACT_STEREOTYPE + ">>";
        }

        private String id(String fqn) {
            return fqn.replaceAll("[^A-Za-z0-9_]", "_");
        }

        private String nsId(String label) {
            return label.replaceAll("[^A-Za-z0-9_]", "_");
        }

        private String escape(String s) {
            return s.replace("\\", "\\\\").replace("\"", "\\\"");
        }
    }
}
