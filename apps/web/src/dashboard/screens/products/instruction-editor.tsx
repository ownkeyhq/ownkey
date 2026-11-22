import { renderInstructions } from "@ownkey/core/markdown";
import { Markdown } from "@tiptap/markdown";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import {
  type Editor,
  EditorContent,
  Extension,
  Mark,
  useEditor,
  useEditorState,
} from "@tiptap/react";
import { BubbleMenu } from "@tiptap/react/menus";
import StarterKit from "@tiptap/starter-kit";
import { Bold, Check, Italic, Link2, List, ListOrdered, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button, Field, Input } from "../../kit/index.ts";

function instructionUrl(value: string) {
  const url = URL.parse(value.trim());
  return url?.protocol === "https:" || url?.protocol === "mailto:" ? url.href : null;
}

const InstructionStarterKit = StarterKit.extend({
  addExtensions() {
    return (this.parent?.() ?? []).map((extension) =>
      extension instanceof Mark && extension.name === "link"
        ? extension.extend({
            addAttributes() {
              return {
                ...this.parent?.(),
                title: {
                  default: null,
                  parseHTML: (element) => element.getAttribute("title"),
                },
              };
            },
            renderMarkdown(node, helpers) {
              const href = String(node.attrs?.href ?? "");
              const destination = /[()\s]/.test(href)
                ? `<${href.replaceAll("<", "%3C").replaceAll(">", "%3E")}>`
                : href;
              const title = String(node.attrs?.title ?? "")
                .replaceAll("&", "&amp;")
                .replaceAll("\\", "\\\\")
                .replaceAll('"', '\\"')
                .replaceAll("\r", "&#13;")
                .replaceAll("\n", "&#10;");
              return `[${helpers.renderChildren(node)}](${destination}${title ? ` "${title}"` : ""})`;
            },
          })
        : extension,
    );
  },
});

function allowedListDepth(node: ProseMirrorNode, parentDepth = 0): boolean {
  const isList = node.type.name === "bulletList" || node.type.name === "orderedList";
  const depth = isList ? parentDepth + 1 : parentDepth;
  if (depth > 2) return false;
  for (let index = 0; index < node.childCount; index++) {
    if (!allowedListDepth(node.child(index), depth)) return false;
  }
  return true;
}

const instructionListDepth = Extension.create({
  name: "instructionListDepth",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        filterTransaction: (transaction) =>
          !transaction.docChanged || allowedListDepth(transaction.doc),
      }),
    ];
  },
});

const extensions = [
  InstructionStarterKit.configure({
    blockquote: false,
    code: false,
    codeBlock: false,
    heading: false,
    horizontalRule: false,
    strike: false,
    underline: false,
    link: {
      autolink: false,
      linkOnPaste: false,
      openOnClick: false,
      isAllowedUri: (url) => instructionUrl(url) !== null,
    },
  }),
  Markdown,
  instructionListDepth,
];

function Formatting({ editor, label }: { editor: Editor; label: string }) {
  const [link, setLink] = useState<string | null>(null);
  const linkInput = useRef<HTMLInputElement>(null);
  const url = link === null ? null : instructionUrl(link);
  const active = useEditorState({
    editor,
    selector: ({ editor }) => ({
      bold: editor.isActive("bold"),
      italic: editor.isActive("italic"),
      bulletList: editor.isActive("bulletList"),
      orderedList: editor.isActive("orderedList"),
      link: editor.isActive("link"),
    }),
  });
  const editingLink = link !== null;
  useLayoutEffect(() => {
    if (editingLink) linkInput.current?.focus();
    editor.commands.setMeta("instructionsFormatting", "updatePosition");
  }, [editingLink, editor]);

  const tools = [
    {
      label: "Bold",
      icon: Bold,
      pressed: active.bold,
      run: () => editor.chain().focus().toggleBold().run(),
    },
    {
      label: "Italic",
      icon: Italic,
      pressed: active.italic,
      run: () => editor.chain().focus().toggleItalic().run(),
    },
    {
      label: "Bulleted list",
      icon: List,
      pressed: active.bulletList,
      run: () => editor.chain().focus().toggleBulletList().run(),
    },
    {
      label: "Numbered list",
      icon: ListOrdered,
      pressed: active.orderedList,
      run: () => editor.chain().focus().toggleOrderedList().run(),
    },
    {
      label: "Link",
      icon: Link2,
      pressed: active.link,
      run: () => setLink(editor.getAttributes("link").href ?? ""),
    },
  ];

  function closeLink() {
    setLink(null);
    editor.commands.focus();
  }

  function saveLink() {
    if (url === null) return;
    editor.commands.setLink({ href: url });
    closeLink();
  }

  return (
    <BubbleMenu
      editor={editor}
      pluginKey="instructionsFormatting"
      updateDelay={0}
      options={{ offset: 8, onHide: () => setLink(null) }}
      className="flex max-w-[calc(100vw-24px)] flex-wrap items-center gap-1 rounded-frame bg-frame p-1 shadow-raised-md"
      role="group"
      aria-label={`${label} formatting`}
    >
      {link === null ? (
        tools.map(({ label: name, icon: Icon, pressed, run }) => (
          <Button
            key={name}
            type="button"
            size="sm"
            variant="ghost"
            className="size-[30px] px-0 aria-pressed:bg-well"
            aria-label={name}
            aria-pressed={pressed}
            title={name}
            onMouseDown={(event) => event.preventDefault()}
            onClick={run}
          >
            <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
          </Button>
        ))
      ) : (
        <fieldset
          aria-label="Edit link"
          className="flex flex-wrap items-center gap-1"
          data-drawer-handles-escape
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              closeLink();
            }
          }}
        >
          <Input
            ref={linkInput}
            className="h-[30px] w-44"
            value={link}
            aria-label="Link address"
            placeholder="https:// or mailto:"
            onChange={(event) => setLink(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                saveLink();
              }
            }}
          />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="size-[30px] px-0"
            aria-label="Apply link"
            disabled={url === null}
            onClick={saveLink}
          >
            <Check size={16} strokeWidth={1.75} aria-hidden="true" />
          </Button>
          {active.link && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                editor.commands.unsetLink();
                closeLink();
              }}
            >
              Remove link
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="size-[30px] px-0"
            aria-label="Cancel link"
            onClick={closeLink}
          >
            <X size={16} strokeWidth={1.75} aria-hidden="true" />
          </Button>
        </fieldset>
      )}
    </BubbleMenu>
  );
}

export default function InstructionEditor({
  label,
  help,
  error,
  value,
  onChange,
  readOnly,
}: {
  label: string;
  help: string;
  error: string | undefined;
  value: string;
  onChange: (markdown: string) => void;
  readOnly: boolean;
}) {
  return (
    <Field label={label} help={help} error={error}>
      {(attrs) => (
        <EditorField
          attrs={{ ...attrs, "aria-label": label }}
          value={value}
          onChange={onChange}
          readOnly={readOnly}
        />
      )}
    </Field>
  );
}

function EditorField({
  attrs,
  value,
  onChange,
  readOnly,
}: {
  attrs: { id: string; "aria-label": string; "aria-describedby"?: string; "aria-invalid"?: true };
  value: string;
  onChange: (markdown: string) => void;
  readOnly: boolean;
}) {
  const applied = useRef(value);
  const [initialContent] = useState(() => renderInstructions(value) ?? "");
  const editor = useEditor({
    extensions,
    content: initialContent,
    editable: !readOnly,
    immediatelyRender: false,
    onUpdate: ({ editor }) => {
      applied.current = editor.isEmpty ? "" : editor.getMarkdown();
      onChange(applied.current);
    },
  });

  useLayoutEffect(() => {
    if (editor && applied.current !== value) {
      applied.current = value;
      editor.commands.setContent(renderInstructions(value) ?? "", { emitUpdate: false });
    }
  }, [editor, value]);

  const {
    id,
    "aria-label": label,
    "aria-describedby": description,
    "aria-invalid": invalid,
  } = attrs;
  useEffect(() => {
    if (!editor) return;
    editor.setEditable(!readOnly, false);
    editor.setOptions({
      editorProps: {
        attributes: {
          id,
          "aria-label": label,
          "aria-describedby": description ?? "",
          "aria-invalid": String(Boolean(invalid)),
          "aria-readonly": String(readOnly),
          "aria-multiline": "true",
          role: "textbox",
          class: "buyer-instructions-editor",
        },
      },
    });
  }, [description, editor, id, invalid, label, readOnly]);

  return (
    <div>
      <EditorContent editor={editor} />
      {editor && !readOnly && <Formatting editor={editor} label={label} />}
    </div>
  );
}
