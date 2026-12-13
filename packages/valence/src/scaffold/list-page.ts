import type { CollectionConfig } from '@valencets/cms'
import { pascalCase, singularize } from '../codegen/naming.js'

export function generateListPage (collection: CollectionConfig): string {
  const label = collection.labels?.plural ?? pascalCase(collection.slug)

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${label}</title>
  <link rel="stylesheet" href="/styles.css">
  <style>
    .page { max-width: 720px; margin: 0 auto; padding: var(--val-space-8) var(--val-space-4); }
    .page h1 {
      font-size: var(--val-text-2xl);
      font-weight: var(--val-weight-bold);
      margin-bottom: var(--val-space-6);
    }
    .list { list-style: none; display: flex; flex-direction: column; gap: var(--val-space-3); }
    .list-item {
      display: block;
      padding: var(--val-space-4);
      border: 1px solid var(--val-color-border);
      border-radius: var(--val-radius-lg);
      text-decoration: none;
      color: var(--val-color-text);
      transition: border-color var(--val-duration-fast);
    }
    .list-item:hover { border-color: var(--val-color-primary); }
    .list-item h2 {
      font-size: var(--val-text-base);
      font-weight: var(--val-weight-medium);
      font-family: var(--val-font-sans);
    }
    .list-item time {
      font-size: var(--val-text-xs);
      color: var(--val-color-text-muted);
    }
    .empty {
      color: var(--val-color-text-muted);
      padding: var(--val-space-8) 0;
      text-align: center;
    }
  </style>
</head>
<body>
  <div class="page">
    <h1>${label}</h1>
    <ul class="list" id="list"></ul>
    <p class="empty" id="empty" hidden>No ${label.toLowerCase()} yet. Create one in the <a href="/admin/${collection.slug}">admin panel</a>.</p>
  </div>

  <!-- External, not inline: the default CSP (script-src 'self') blocks inline scripts. -->
  <script type="module" src="/js/${collection.slug}-list.js"></script>
</body>
</html>
`
}

/** Served from public/js/<slug>-list.js. */
export function generateListScript (collection: CollectionConfig): string {
  const singular = collection.labels?.singular ?? pascalCase(singularize(collection.slug))
  const titleField = collection.fields.find(f => f.type === 'text')?.name ?? 'id'
  return `const res = await fetch('/api/${collection.slug}?sort=created_at&dir=desc')
if (res.ok) {
  const { docs } = await res.json()
  const list = document.getElementById('list')
  const empty = document.getElementById('empty')
  if (docs.length === 0) {
    empty.hidden = false
  }
  for (const item of docs) {
    const a = document.createElement('a')
    a.className = 'list-item'
    a.href = '/${collection.slug}/' + encodeURIComponent(item.id)
    const h2 = document.createElement('h2')
    h2.textContent = item.${titleField} ?? '${singular}'
    a.appendChild(h2)
    if (item.created_at) {
      const time = document.createElement('time')
      time.textContent = new Date(item.created_at).toLocaleDateString()
      a.appendChild(time)
    }
    list.appendChild(a)
  }
}
`
}
