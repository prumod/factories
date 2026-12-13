/**
 * A mention-shaped `@`: one that no letter or digit precedes (so an email address stays whole) and a login or team
 * character follows (or an HTML reference that decodes to one). It is written as a literal `@` or as an HTML reference
 * that a Markdown reader decodes to `@`: `&#64;`, `&#x40;` or `&commat;`.
 */
const MENTION = /(?<![A-Za-z0-9])(?:@|&#0*64;|&#x0*40;|&commat;)(?=[A-Za-z0-9&])/gi;

/**
 * Text bound for the Code host with every mention defused, wherever it sits (inside code too, where a reader may not
 * treat it as code): a zero-width joiner after the `@` keeps the name from linking. Cut the text before this, never after.
 */
export function neutralizeMentions(text: string): string {
  return text.replaceAll(MENTION, (match) => `${match}‍`);
}
