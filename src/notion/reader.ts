import type { Client } from "@notionhq/client";
import { notionError } from "./client.js";
import { notionId } from "./ids.js";

// One row of the compact note index. The model sees these fields; code keeps the URL.
export type IndexNote = {
  id: string;
  url: string;
  title: string;
  category?: string;
  status?: string;
  capturedAt?: string;
  tags: string[];
  project?: string;
};

export interface NoteReader {
  listNotes(limit: number): Promise<{ notes: IndexNote[]; more: boolean }>;
  pageText(pageId: string, maxChars: number): Promise<string>;
}

type Property = {
  type?: string;
  title?: { plain_text?: string }[];
  rich_text?: { plain_text?: string }[];
  select?: { name?: string } | null;
  multi_select?: { name?: string }[];
  date?: { start?: string } | null;
};

const plain = (parts?: { plain_text?: string }[]): string => (parts ?? []).map((part) => part.plain_text ?? "").join("").trim();

// Read-only access for Ask: it only queries the data source and lists page blocks.
// It has no create, update, move, or delete call.
export class NotionReader implements NoteReader {
  constructor(private client: Pick<Client, "dataSources" | "blocks">, readonly dataSourceId: string) {}

  async listNotes(limit: number): Promise<{ notes: IndexNote[]; more: boolean }> {
    const notes: IndexNote[] = [];
    let cursor: string | undefined;
    try {
      do {
        const result = await this.client.dataSources.query({
          data_source_id: this.dataSourceId,
          sorts: [{ property: "Captured At", direction: "descending" }],
          page_size: Math.min(100, limit - notes.length + 1),
          ...(cursor ? { start_cursor: cursor } : {}),
        });
        for (const page of result.results) {
          if (!("properties" in page) || !("url" in page)) continue;
          const props = page.properties as Record<string, Property>;
          const created = "created_time" in page ? String(page.created_time) : undefined;
          const capturedAt = props["Captured At"]?.date?.start ?? created;
          const project = plain(props.Project?.rich_text);
          notes.push({
            id: notionId(page.id), url: page.url,
            title: plain(props.Name?.title) || "Untitled",
            ...(props.Category?.select?.name ? { category: props.Category.select.name } : {}),
            ...(props.Status?.select?.name ? { status: props.Status.select.name } : {}),
            ...(capturedAt ? { capturedAt } : {}),
            tags: (props.Tags?.multi_select ?? []).flatMap((tag) => tag.name ? [tag.name] : []),
            ...(project ? { project } : {}),
          });
        }
        cursor = result.has_more && result.next_cursor ? result.next_cursor : undefined;
      } while (cursor && notes.length <= limit);
    } catch (error) { throw notionError(error); }
    return { notes: notes.slice(0, limit), more: notes.length > limit || cursor !== undefined };
  }

  // Plain text of a page's top-level blocks, cut at maxChars. Images and other non-text blocks are skipped.
  async pageText(pageId: string, maxChars: number): Promise<string> {
    let text = "";
    let cursor: string | undefined;
    try {
      do {
        const result = await this.client.blocks.children.list({
          block_id: pageId, page_size: 100, ...(cursor ? { start_cursor: cursor } : {}),
        });
        for (const block of result.results) {
          if (!("type" in block)) continue;
          const body = (block as unknown as Record<string, { rich_text?: { plain_text?: string }[] }>)[block.type];
          const line = plain(body?.rich_text);
          if (line) text += (text ? "\n" : "") + line;
          if (text.length >= maxChars) return text.slice(0, maxChars);
        }
        cursor = result.has_more && result.next_cursor ? result.next_cursor : undefined;
      } while (cursor);
    } catch (error) { throw notionError(error); }
    return text;
  }
}
