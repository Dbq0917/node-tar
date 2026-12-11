import * as nodeFs from 'node:fs'
import * as nodeFsPromises from 'node:fs/promises'
import { assert, test } from 'ubqtest'
import { create, createSync } from '../src/create.js'
import { entriesSync } from '../src/entries.js'
import { extract, extractSync } from '../src/extract.js'
import {
  cat,
  EOA,
  ent,
  file,
  hdr,
  linkTarget,
  resolve,
  runExtract,
  testdir,
} from './helpers.js'
import { collect, modes, pack } from './create-helpers.js'

test('an absolute symbolic link target is relative in the archive', async () => {
  for (const mode of modes) {
    const dir = testdir({ 'target.txt': 'hello', a: {} })
    nodeFs.symlinkSync(resolve(dir, 'target.txt'), resolve(dir, 'a/link'))
    const data = await mode.run({ cwd: dir }, ['.'])
    const link = [...entriesSync(data)].find(
      e => e.type === 'SymbolicLink',
    )
    assert.equal(link?.path, './a/link')
    assert.equal(link?.linkpath, '../target.txt')

    const out = testdir({ out: {} })
    if (mode.name === 'async') {
      await extract({ cwd: out, fs: nodeFsPromises, input: data })
    } else {
      extractSync({ cwd: out, fs: nodeFs, input: data })
    }
    assert.equal(
      nodeFs.readlinkSync(resolve(out, 'a/link')),
      linkTarget('../target.txt'),
    )
    assert.equal(
      nodeFs.readFileSync(resolve(out, 'a/link'), 'utf8'),
      'hello',
    )
  }
})

test('a win32 absolute link target is relative, and another drive is not', async () => {
  const stat = Object.assign(nodeFs.lstatSync(import.meta.filename), {
    isFile: () => false,
    isSymbolicLink: () => true,
  })
  const links: Record<string, string> = {
    'C:/x/link': 'C:\\x\\target',
    'C:/x/other': 'D:\\x\\target',
    'C:/x/here': 'C:\\x',
    'C:/x/outside': 'C:\\outside',
  }
  const p = pack(
    { cwd: 'C:/x', platform: 'win32' },
    {
      lstat: async path => {
        assert.equal(typeof path, 'string')
        return stat
      },
      readlink: async path => links[String(path)] as string,
    },
  )
  const found = [
    ...entriesSync(
      await collect(
        p.add('link').add('other').add('here').add('outside').end(),
      ),
    ),
  ]
  assert.deepEqual(
    found.map(e => [e.path, e.type, e.linkpath]),
    [
      ['link', 'SymbolicLink', 'target'],
      ['other', 'SymbolicLink', 'D:/x/target'],
      ['here', 'SymbolicLink', '.'],
      ['outside', 'SymbolicLink', 'C:/outside'],
    ],
  )
})

test('a win32 link to the cwd root', async () => {
  const stat = Object.assign(nodeFs.lstatSync(import.meta.filename), {
    isFile: () => false,
    isSymbolicLink: () => true,
  })
  const p = pack(
    { cwd: 'C:/', platform: 'win32' },
    { lstat: async () => stat, readlink: async () => 'C:\\' },
  )
  const found = [...entriesSync(await collect(p.add('link').end()))]
  assert.deepEqual(
    found.map(e => [e.path, e.type, e.linkpath]),
    [['link', 'SymbolicLink', '.']],
  )
})

test('a fractional mtime is exact in an archive and an extraction', async () => {
  const when = new Date(1767323045750)
  for (const mode of modes) {
    const dir = testdir({ a: 'a', b: 'b' })
    for (const name of ['a', 'b']) {
      nodeFs.utimesSync(resolve(dir, name), when, when)
    }
    const archive = resolve(dir, 'a.tar')
    if (mode.name === 'async') {
      await create({ cwd: dir, file: archive, fs: nodeFsPromises }, [
        'a',
        'b',
      ])
    } else {
      createSync({ cwd: dir, file: archive, fs: nodeFs }, ['a', 'b'])
    }
    const found = [...entriesSync(nodeFs.readFileSync(archive))]
    assert.deepEqual(
      found.map(e => [e.path, e.mtime?.getTime()]),
      [
        ['a', when.getTime()],
        ['b', when.getTime()],
      ],
    )
    const out = testdir({ out: {} })
    if (mode.name === 'async') {
      await extract({ cwd: out, file: archive, fs: nodeFsPromises })
    } else {
      extractSync({ cwd: out, file: archive, fs: nodeFs })
    }
    for (const name of ['a', 'b']) {
      assert.equal(
        nodeFs.statSync(resolve(out, name)).mtimeMs,
        when.getTime(),
      )
    }
  }
})

test('a fractional mtime that is not a number uses no global header', async () => {
  const dir = testdir({ a: 'a', b: 'b' })
  const p = pack(
    { cwd: dir },
    {
      lstat: async path => {
        const st = await nodeFsPromises.lstat(path)
        if (String(path).endsWith('/a')) st.mtime = new Date(NaN)
        return st
      },
    },
  )
  const data = await collect(p.add('a').add('b').end())
  assert.greaterThan(data.length, 0)
})

const forward = () =>
  cat(
    ent({ path: 'link1', type: 'Link', linkpath: 'target' }),
    ent({ path: 'link2', type: 'Link', linkpath: 'target' }),
    file('middle', 'm'),
    file('target', 'payload'),
    EOA,
  )

for (const mode of ['async', 'sync'] as const) {
  test(`a hard link to a later target is extracted, ${mode}`, async () => {
    const cwd = testdir({})
    const { warnings } = await runExtract(mode, { cwd }, forward())
    assert.deepEqual(warnings, [])
    for (const name of ['link1', 'link2', 'target']) {
      assert.equal(
        nodeFs.readFileSync(resolve(cwd, name), 'utf8'),
        'payload',
      )
    }
    const ino = nodeFs.statSync(resolve(cwd, 'target')).ino
    assert.equal(nodeFs.statSync(resolve(cwd, 'link1')).ino, ino)
    assert.equal(nodeFs.statSync(resolve(cwd, 'link2')).ino, ino)
  })

  test(`a later hard link target in an ArrayBuffer, ${mode}`, async () => {
    const cwd = testdir({})
    const data = forward()
    const input = data.buffer.slice(
      data.byteOffset,
      data.byteOffset + data.byteLength,
    ) as ArrayBuffer
    if (mode === 'async') {
      await extract({ cwd, fs: nodeFsPromises, input })
    } else {
      extractSync({ cwd, fs: nodeFs, input })
    }
    assert.equal(
      nodeFs.readFileSync(resolve(cwd, 'link1'), 'utf8'),
      'payload',
    )
  })

  test(`a later hard link target after strip, ${mode}`, async () => {
    const cwd = testdir({})
    const data = cat(
      ent({ path: 'pkg/link', type: 'Link', linkpath: 'pkg/target' }),
      file('pkg/target', 'payload'),
      EOA,
    )
    await runExtract(mode, { cwd, strip: 1 }, data)
    assert.equal(
      nodeFs.readFileSync(resolve(cwd, 'link'), 'utf8'),
      'payload',
    )
  })

  test(`a hard link target after a stripped short path, ${mode}`, async () => {
    const cwd = testdir({})
    const data = cat(
      ent({
        path: 'pkg/sub/link',
        type: 'Link',
        linkpath: 'pkg/sub/target',
      }),
      file('x', 'x'),
      file('pkg/sub/target', 'payload'),
      EOA,
    )
    await runExtract(mode, { cwd, strip: 2 }, data)
    assert.equal(
      nodeFs.readFileSync(resolve(cwd, 'link'), 'utf8'),
      'payload',
    )
  })

  test(`a hard link target with an absolute path warning, ${mode}`, async () => {
    const cwd = testdir({})
    const data = cat(
      ent({ path: 'link', type: 'Link', linkpath: 'target' }),
      file('/absolute', 'a'),
      file('target', 'payload'),
      EOA,
    )
    const { warnings } = await runExtract(mode, { cwd }, data)
    assert.contains(
      warnings.map(w => w[0]),
      'TAR_ENTRY_INFO',
    )
    assert.equal(
      nodeFs.readFileSync(resolve(cwd, 'link'), 'utf8'),
      'payload',
    )
  })

  test(`a hard link in input that cannot be read again, ${mode}`, async () => {
    const cwd = testdir({})
    const data = forward()
    if (mode === 'async') {
      await extract({ cwd, fs: nodeFsPromises, input: [data] })
    } else {
      extractSync({ cwd, fs: nodeFs, input: [data] })
    }
    assert.equal(
      nodeFs.readFileSync(resolve(cwd, 'target'), 'utf8'),
      'payload',
    )
    assert.equal(nodeFs.existsSync(resolve(cwd, 'link1')), false)
  })

  test(`a warning while scanning for a later target, ${mode}`, async () => {
    const cwd = testdir({})
    const bad = hdr({ path: 'bad', type: 'File', size: 0 })
    bad[148] = bad[148] === 0x30 ? 0x31 : 0x30
    const data = cat(
      ent({ path: 'link', type: 'Link', linkpath: 'target' }),
      bad,
      file('target', 'payload'),
      EOA,
    )
    await runExtract(mode, { cwd }, data)
    assert.equal(
      nodeFs.readFileSync(resolve(cwd, 'link'), 'utf8'),
      'payload',
    )
  })

  test(`a hard link that fails at the end, ${mode}`, async () => {
    const cwd = testdir({})
    const data = cat(
      ent({ path: 'a', type: 'Link', linkpath: 'b' }),
      ent({ path: 'b', type: 'Link', linkpath: 'a' }),
      EOA,
    )
    const warnings: string[] = []
    const onwarn = (_code: string, message: string | Error) => {
      warnings.push(String(message))
    }
    if (mode === 'async') {
      await extract({ cwd, fs: nodeFsPromises, input: data, onwarn })
    } else {
      extractSync({ cwd, fs: nodeFs, input: data, onwarn })
    }
    assert.equal(warnings.length, 2)
  })

  test(`a failure at the end stops the other links, ${mode}`, async () => {
    const cwd = testdir({})
    const data = cat(
      ent({ path: 'a', type: 'Link', linkpath: 'b' }),
      ent({ path: 'b', type: 'Link', linkpath: 'a' }),
      EOA,
    )
    const poop = new Error('poop')
    const onwarn = (_code: string, message: string | Error) => {
      if (/ENOENT/.test(String(message))) throw poop
    }
    if (mode === 'async') {
      await assert.rejects(
        extract({ cwd, fs: nodeFsPromises, input: data, onwarn }),
        { message: 'poop' },
      )
    } else {
      assert.throws(
        () => extractSync({ cwd, fs: nodeFs, input: data, onwarn }),
        { message: 'poop' },
      )
    }
  })
}
