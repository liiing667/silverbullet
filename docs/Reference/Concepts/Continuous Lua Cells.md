---
references:
- client/space_lua/continuous_cells.ts
- client/space_lua/cell_regions.ts
---

# Continuous Lua cells

`page-lua`, `lua-cell`, and `lua-unit` fenced code blocks turn a page into a
small notebook. Each block is a computation unit:

````markdown
```page-lua id="price"
price = 42
```

```page-lua id="total"
return price * 2
```
````

The first time a cell runs, SilverBullet writes its confirmed result into the
page as an updatable result region:

````markdown
```page-lua id="price"
price = 42
```
<!--#cell-result id="price" state="confirmed" ... -->
42
<!--/cell-result-->
````

The marker is an ordinary HTML comment, so other Markdown tools hide it and
still display the result body. SilverBullet uses it to keep three things
distinct when the note is closed and opened again:

* the code block (the source of truth);
* the confirmed result body;
* the cell state — `confirmed`, `pending`, or `failed` — plus its
  dependencies and last value.

# Evaluation model

* Blocks share one page scope. A later cell can read globals assigned by
  earlier cells; forward references are resolved lazily.
* Global writes follow document order for ordinary reads: a cell sees the
  nearest preceding writer for a global. A forward reference can still bring
  a later definition in on demand.
* A cell may `return` a value. Without a `return`, its last assigned global
  is shown as its result.
* Only the edited cell and the cells that depend on it are re-run. Independent
  confirmed cells keep their persisted result and do not repeat side effects.
* Moving an unchanged cell (code hash and id unchanged) does not recompute
  it. Deleting a code block invalidates readers recorded by its previous
  result marker; the orphaned marker is removed during the next update.
* Reads made through a helper function or a branch are tracked at run time,
  so indirect calls, branches, function tables and dynamic data-source
  selection invalidate the same as direct reads.
* If an external read fails, the affected cell becomes `failed` and its body
  is replaced by the error. A previous value is never shown as a new success.
* The rendered result body is capped at 16 KiB. The marker also stores the
  serializable scalar/table snapshot needed to restore cross-cell values.
  Functions and tables containing functions cannot be serialized; their owner
  cell is replayed only when a later reader actually needs that binding.
  Complete independent scalar outputs remain restored without rerunning.

# Updating

Editing a cell schedules an update automatically. `Continuous Cells: Update`
forces a refresh of the current page. From Lua, `markdown.updateContinuousCells(text)`
applies the same transform without touching the editor.

The editor shows a compact status chip over each persisted result region:
`Confirmed cell result`, `Cell result · pending update`, or
`Cell result · update failed`. The code fence, rendered result body, and
status marker remain separate text constructs, so closing and reopening the
page preserves all three.
