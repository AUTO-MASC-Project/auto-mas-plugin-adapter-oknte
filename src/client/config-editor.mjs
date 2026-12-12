export function mount(element, initial) {
  let context = initial
  let selected
  let request
  const status = document.createElement('p')
  status.setAttribute('role', 'status')
  const fields = document.createElement('div')
  const reload = document.createElement('button')
  reload.type = 'button'
  reload.textContent = '重新读取配置'
  reload.addEventListener('click', load)
  element.append(status, fields, reload)
  update(initial)

  function update(next) {
    context = next
    const file = next.inputs?.configFile
    const key = file && next.scriptId ? JSON.stringify([next.scriptId, file, next.inputs?.configTarget ?? '']) : ''
    if (key === selected) return
    selected = key
    load()
  }

  async function load() {
    request?.abort()
    fields.replaceChildren()
    reload.hidden = !selected
    if (!selected) {
      status.textContent = '请选择任务配置。'
      return
    }
    context.onChange('')
    const current = new AbortController()
    request = current
    status.textContent = '正在读取配置…'
    try {
      const response = await fetch('/api/ui/v1/query', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: current.signal,
        body: JSON.stringify({ id: context.inputs.configTarget ? 'oknte.config.fields' : 'oknte.native.task-fields',
          input: { scriptId: context.scriptId, configFile: context.inputs.configFile, configTarget: context.inputs.configTarget } }),
      })
      const result = await response.json()
      if (current.signal.aborted) return
      if (!response.ok || !result.data?.fields) throw new Error(result.message ?? result.error ?? '无法读取任务配置')
      render(result.data)
    } catch (error) {
      if (!current.signal.aborted) status.textContent = error instanceof Error ? error.message : String(error)
    }
  }

  function render({ fields: schema, revision }) {
    status.textContent = schema.length ? '' : '该文件没有可编辑字段。'
    const entries = new Map()
    const invalid = new Set()
    for (const { path, kind, value } of schema) {
      const id = JSON.stringify(path)
      const name = path.join(' / ')
      const group = document.createElement('div')
      group.style.marginBottom = '0.75rem'
      fields.append(group)
      const publish = next => {
        const same = JSON.stringify(next) === JSON.stringify(value)
        if (same) entries.delete(id)
        else entries.set(id, { path, value: next })
        const output = entries.size && !invalid.size ? JSON.stringify({ revision, changes: [...entries.values()] }) : ''
        context.onChange(output)
      }
      if (kind === 'routines') {
        const title = document.createElement('strong')
        title.textContent = name
        const list = document.createElement('ol')
        const order = value.map(row => ({ ...row }))
        group.append(title, list)
        const paint = () => {
          list.replaceChildren(...order.map((row, index) => {
            const item = document.createElement('li')
            const toggle = document.createElement('input')
            toggle.type = 'checkbox'
            toggle.checked = row.enabled
            toggle.addEventListener('change', () => { row.enabled = toggle.checked; publish(order) })
            const label = document.createElement('label')
            label.append(toggle, ` ${row.label} `)
            item.append(label)
            for (const [offset, text] of [[-1, '上移'], [1, '下移']]) {
              const button = document.createElement('button')
              button.type = 'button'
              button.textContent = text
              button.setAttribute('aria-label', text + row.label)
              button.disabled = !order[index + offset]
              button.addEventListener('click', () => {
                const other = index + offset
                order[index] = order[other]
                order[other] = row
                paint()
                publish(order)
              })
              item.append(button)
            }
            return item
          }))
        }
        paint()
        continue
      }
      const label = document.createElement('label')
      const input = document.createElement(kind === 'list' ? 'textarea' : 'input')
      const error = document.createElement('small')
      error.setAttribute('role', 'status')
      if (kind === 'list') {
        input.rows = 3
        input.value = JSON.stringify(value)
      } else if (typeof value === 'boolean') {
        input.type = 'checkbox'
        input.checked = value
      } else {
        input.type = typeof value === 'number' ? 'number' : 'text'
        if (input.type === 'number') input.step = 'any'
        input.value = String(value)
      }
      label.append(`${name} `, input)
      group.append(label, error)
      input.addEventListener('input', () => {
        try {
          const next = kind === 'list' ? JSON.parse(input.value)
            : input.type === 'number' ? input.valueAsNumber : input.type === 'checkbox' ? input.checked : input.value
          if (kind === 'list' && !Array.isArray(next)) throw new Error('请输入 JSON 列表')
          if (input.type === 'number' && !Number.isFinite(next)) throw new Error('请输入有效数字')
          invalid.delete(id)
          error.textContent = ''
          publish(next)
        } catch {
          invalid.add(id)
          error.textContent = kind === 'list' ? '请输入 JSON 列表。' : '请输入有效数字。'
          context.onChange('')
        }
      })
    }
  }

  return { update, dispose() { request?.abort(); element.replaceChildren() } }
}
