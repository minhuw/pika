/**
 * The documents that the messages of `#pika-012-release` refer to (View 10).
 *
 * On its own because both sides need it: the browser seeds the documents (`documents.ts`), and the fixture server
 * writes their ids into messages (`fixtures.ts`) and answers the export of the notes (`backend.ts`).
 */
export const RELEASE_NOTES_ID = "doc_q7LrX0b2Yt5mVd9KcE1hZw";
/** With `-_` and `_-`, which Markdown would read as emphasis. */
export const RELEASE_BLOCKERS_ID = "doc_Rb4-_tK9wQz2Lm_-8HsNcY";

/** How the last edit of the notes changes them. */
export const NOTES_EDIT = {
	before: "Upgrading replaces the SQLite file.",
	after: "Upgrading is forward-only: back up the SQLite file before the first start, because 0.12 migrates it in place.",
};

export const RELEASE_NOTES = `Chatrooms, cloud documents and the warm paper theme are the three things people will notice. ${NOTES_EDIT.after}

## Chatrooms

Messages of one sender stand together, and a message says which Bots it woke. Documents open beside the room.

## Cloud documents

Text, tables, slides, diagrams and LaTeX live on the server. Agents edit them directly or propose changes for review.

## Upgrade

1. Stop the server and copy the SQLite file.
2. Start 0.12.0 and wait until the migration is finished.
3. Update Desktop and every node.

An older server cannot open the file after that.
`;
