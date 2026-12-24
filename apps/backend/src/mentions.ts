const MENTION = /(?<![A-Za-z0-9])(?:@|&#0*64;|&#x0*40;|&commat;)(?=[A-Za-z0-9&])/gi;

export function neutralizeMentions(text: string): string {
  return text.replaceAll(MENTION, (match) => `${match}‍`);
}
