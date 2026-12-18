// @vitest-environment happy-dom
import { describe, it, expect, beforeEach } from 'vitest'
import { renderFieldInput } from '../admin/field-renderers.js'
import { renderEditView } from '../admin/edit-view.js'
import { collection } from '../schema/collection.js'
import { field } from '../schema/fields.js'

describe('Admin client JS for blocks field', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('adding a block creates expected DOM structure', async () => {
    document.body.innerHTML = '<div class="blocks-field" data-blocks-config="[{&quot;slug&quot;:&quot;hero&quot;,&quot;fields&quot;:[{&quot;type&quot;:&quot;text&quot;,&quot;name&quot;:&quot;heading&quot;}]}]"><input type="hidden" name="content" value="[]"><div class="blocks-add"><select class="blocks-type-select"><option value="hero">hero</option></select><button type="button" class="blocks-add-btn">+ Add block</button></div></div>'
    const { initBlocksFields } = await import('../admin/editor/blocks-client.js')
    initBlocksFields()
    const addBtn = document.querySelector('.blocks-add-btn') as HTMLButtonElement
    addBtn.click()
    expect(document.querySelector('.blocks-item')).not.toBeNull()
    const hidden = document.querySelector('input[type="hidden"]') as HTMLInputElement
    const parsed = JSON.parse(hidden.value)
    expect(parsed).toHaveLength(1)
    expect(parsed[0].blockType).toBe('hero')
  })

  it('removing a block updates hidden input JSON', async () => {
    document.body.innerHTML = '<div class="blocks-field" data-blocks-config="[{&quot;slug&quot;:&quot;hero&quot;,&quot;fields&quot;:[{&quot;type&quot;:&quot;text&quot;,&quot;name&quot;:&quot;heading&quot;}]}]"><input type="hidden" name="content" value="[{&quot;blockType&quot;:&quot;hero&quot;,&quot;heading&quot;:&quot;Hello&quot;}]"><fieldset class="blocks-item" data-block-index="0" data-block-type="hero"><legend>hero</legend><label class="form-field"><span>heading</span><input class="form-input" type="text" name="heading" value="Hello"></label><button type="button" class="blocks-remove">Remove</button></fieldset><div class="blocks-add"><select class="blocks-type-select"><option value="hero">hero</option></select><button type="button" class="blocks-add-btn">+ Add block</button></div></div>'
    const { initBlocksFields } = await import('../admin/editor/blocks-client.js')
    initBlocksFields()
    const removeBtn = document.querySelector('.blocks-remove') as HTMLButtonElement
    removeBtn.click()
    expect(document.querySelector('.blocks-item')).toBeNull()
    const hidden = document.querySelector('input[type="hidden"]') as HTMLInputElement
    const parsed = JSON.parse(hidden.value)
    expect(parsed).toHaveLength(0)
  })
})

// #389: block inputs used to post under their bare child names, so a block child named
// like a collection field overwrote that field on save.
describe('block inputs do not post as top-level fields', () => {
  const content = field.blocks({ name: 'content', blocks: [{ slug: 'hero', fields: [field.text({ name: 'title' })] }] })
  const stored = JSON.stringify([{ blockType: 'hero', title: 'Block title' }])

  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('names stored block inputs under the blocks field', () => {
    const col = collection({ slug: 'pages', fields: [field.text({ name: 'title' }), content] })
    const html = renderEditView(col, { id: 'abc', title: 'Page title', content: [{ blockType: 'hero', title: 'Block title' }] })
    expect(html.match(/name="title"/g)).toHaveLength(1)
    expect(html).toContain('name="content[0][title]" value="Block title"')
  })

  it('serializes a stored block input under its child name', async () => {
    document.body.innerHTML = renderFieldInput(content, stored)
    const { initBlocksFields } = await import('../admin/editor/blocks-client.js')
    initBlocksFields()
    const input = document.querySelector('input[name="content[0][title]"]') as HTMLInputElement
    input.value = 'Edited'
    input.dispatchEvent(new Event('input'))
    const hidden = document.querySelector('input[name="content"]') as HTMLInputElement
    expect(JSON.parse(hidden.value)).toEqual([{ blockType: 'hero', title: 'Edited' }])
  })

  it('names added block inputs under the blocks field and serializes them by child name', async () => {
    document.body.innerHTML = renderFieldInput(content, stored)
    const { initBlocksFields } = await import('../admin/editor/blocks-client.js')
    initBlocksFields()
    const addBtn = document.querySelector('.blocks-add-btn') as HTMLButtonElement
    addBtn.click()
    const added = document.querySelector('input[name="content[1][title]"]') as HTMLInputElement | null
    expect(added).not.toBeNull()
    added!.value = 'Second'
    added!.dispatchEvent(new Event('input'))
    const hidden = document.querySelector('input[name="content"]') as HTMLInputElement
    expect(JSON.parse(hidden.value)).toEqual([{ blockType: 'hero', title: 'Block title' }, { blockType: 'hero', title: 'Second' }])
  })
})
