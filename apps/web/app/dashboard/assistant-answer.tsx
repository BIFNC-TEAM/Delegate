"use client";

import ReactMarkdown, { type Components } from "react-markdown";
import { delegateMarkdown } from "@delegate/model-runtime/markdown";

// Only the host's attachment and citation controls may open external resources.
const components: Components = {
  a: ({ children }) => <span>{children}</span>,
  img: ({ alt }) => <span>{alt}</span>,
  table: ({ children }) => <div className="representative-chat-table"><table>{children}</table></div>,
  input: ({ type, checked }) => type === "checkbox"
    ? <input type="checkbox" checked={!!checked} disabled readOnly tabIndex={-1} /> : null,
};

export function AssistantAnswer({ text }: { text: string }) {
  return (
    <div className="representative-chat-rich-text">
      <ReactMarkdown skipHtml remarkPlugins={[delegateMarkdown]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
