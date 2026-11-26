/**
 * The model's text, as Markdown while it streams: Streamdown, with Shiki for code blocks. Links to
 * the dashboard (a run's `page` path) stay in the app; others open GitHub and the like in a new tab.
 */
import { StreamdownTextPrimitive } from "@assistant-ui/react-streamdown";
import type { StreamdownTextComponents } from "@assistant-ui/react-streamdown";
import { code } from "@streamdown/code";
import { Link } from "@tanstack/react-router";
import { memo } from "react";

/** The dashboard's code theme (components/code.tsx), for both of Streamdown's slots: the dashboard is dark only. */
const SHIKI_THEME = ["github-dark-default", "github-dark-default"] as const;

const LINK = "font-medium text-primary-text underline-offset-4 hover:underline";

const COMPONENTS: StreamdownTextComponents = {
  a: ({ href, children }) =>
    href?.startsWith("/") && !href.startsWith("//") ? (
      <Link to={href} className={LINK}>
        {children}
      </Link>
    ) : (
      <a href={href} target="_blank" rel="noreferrer" className={LINK}>
        {children}
      </a>
    ),
  // Streamdown draws bold as a styled span; screen readers should hear it as strong text.
  strong: ({ children }) => <strong className="font-semibold text-foreground">{children}</strong>,
};

function MarkdownTextImpl() {
  return (
    <StreamdownTextPrimitive
      plugins={{ code }}
      shikiTheme={[...SHIKI_THEME]}
      components={COMPONENTS}
      linkSafety={{ enabled: false }}
      // Copy and download on code; a table in a chat answer needs no toolbar.
      controls={{ code: true, table: false }}
      containerClassName="chat-markdown space-y-3 text-sm leading-relaxed text-foreground/90"
    />
  );
}

export const MarkdownText = memo(MarkdownTextImpl);
