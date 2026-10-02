import type { LanguageProfile } from "./language-profile.js";
import { boundedText, typescriptProfile } from "./typescript-profile.js";

export const tsxProfile: LanguageProfile = Object.freeze<LanguageProfile>({
  ...typescriptProfile,
  id: "tsx",
  grammar: "tsx",
  extensions: Object.freeze([".tsx"]),
  project(node, source) {
    const result = typescriptProfile.project(node, source);
    if (
      !["jsx_element", "jsx_self_closing_element", "jsx_attribute"].includes(
        node.type,
      )
    )
      return result;
    const opening =
      node.type === "jsx_element"
        ? (node.childForFieldName("open_tag") ?? node.firstNamedChild)
        : node;
    const nameNode =
      opening?.childForFieldName("name") ??
      (node.type === "jsx_attribute" ? node.firstNamedChild : null);
    const name = nameNode
      ? boundedText(source, nameNode.startIndex, nameNode.endIndex)
      : null;
    return {
      ...result,
      metadata: {
        signature: null,
        signatureTruncated: false,
        declaration: null,
        import: null,
        accessor: null,
        decorators: [],
        jsx: {
          kind:
            node.type === "jsx_attribute"
              ? "attribute"
              : node.type === "jsx_self_closing_element"
                ? "self-closing"
                : name === null
                  ? "fragment"
                  : "element",
          name,
        },
      },
    };
  },
});
