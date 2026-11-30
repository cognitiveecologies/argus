// A custom adapter for a SQLite source. Point a source at this file in argus.sources.json:
//   { "id": "my-app", "adapter": "./adapters/example-adapter.js", "file": "/path/to/my-app.db" }
//
// read(q, has) gets `q(sql, ...params)` (runs a read-only query, returns rows) and `has(table)`.
// Return { items, containers, links } — see the field list at the top of src/sources.js.
// For a source that isn't SQLite, export `readFolder(dir)` instead of `read`, and use "dir".
export default {
  label: 'My own app',
  read(q, has) {
    if (!has('notes')) return { items: [], containers: [], links: [] };
    const items = q('SELECT id, title, body, created_at FROM notes').map((n) => ({
      kind: 'note', ref: String(n.id), voice: 'mine', title: n.title || '', text: n.body || '',
      date: n.created_at ? String(n.created_at).slice(0, 10) : null,
    }));
    return { items, containers: [], links: [] };
  },
};
