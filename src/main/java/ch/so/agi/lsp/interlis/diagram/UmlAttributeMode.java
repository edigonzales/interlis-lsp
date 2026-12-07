package ch.so.agi.lsp.interlis.diagram;

import java.util.Locale;

/**
 * Controls how UML diagrams render attributes, enumeration values and constraints.
 */
public enum UmlAttributeMode {
    OWN,
    NONE,
    OWN_AND_INHERITED,
    OWN_AND_INHERITED_EMPTY_ABSTRACT;

    public static final UmlAttributeMode DEFAULT = OWN_AND_INHERITED_EMPTY_ABSTRACT;

    boolean includesInheritedAttributes() {
        return this == OWN_AND_INHERITED || this == OWN_AND_INHERITED_EMPTY_ABSTRACT;
    }

    public boolean hidesEmptyMemberCompartments() {
        return this == NONE || this == OWN_AND_INHERITED_EMPTY_ABSTRACT;
    }

    public static UmlAttributeMode from(String value) {
        if (value == null || value.isBlank()) {
            return DEFAULT;
        }
        try {
            return UmlAttributeMode.valueOf(value.trim().toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException ex) {
            return DEFAULT;
        }
    }
}
