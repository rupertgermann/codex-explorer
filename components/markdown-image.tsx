// A local preview must not fetch URLs embedded in stored conversations or notes.
export function MarkdownImage({ alt }: { alt?: string }) {
  return <span className="text-muted-foreground">[{alt || "Image"}]</span>;
}
