import * as nodeFs from 'node:fs'
import * as nodeFsPromises from 'node:fs/promises'
import zlib from 'node:zlib'
import { assert, describe, test } from 'ubqtest'
import * as tar from '../src/server/index.js'
import { makeTar, type Chunks } from './fixtures/make-tar.js'
import { extract, hookFs, isWindows, rootOf, testdir } from './helpers.js'

const file = (path: string, body: string): Chunks => [
  { path, type: 'File', size: body.length },
  body,
]

const many = makeTar([
  { path: 'd/', type: 'Directory' },
  ...Array.from({ length: 400 }, (_, i) => file(`d/f${i}`, 'x')).flat(),
  '',
  '',
])
const gzip = zlib.gzipSync(many)
const truncated = gzip.subarray(0, Math.floor(gzip.length * 0.7))
const one = makeTar([...file('one', '1'), '', ''])

describe('a failed extraction does not leave a partial tree', () => {
  test('compressed input that ends early', async () => {
    const cwd = testdir({})
    await assert.rejects(
      extract({ cwd, fs: nodeFsPromises, input: truncated }),
      { code: 'Z_BUF_ERROR', tarCode: 'TAR_ABORT' },
    )
    assert.deepEqual(nodeFs.readdirSync(cwd), [])
  })

  test('cleanup without fs.rm', async () => {
    const cwd = testdir({})
    const { fs } = hookFs()
    const withoutRm = {
      ...fs,
      readdir: (path: string) => nodeFsPromises.readdir(path),
      rm: undefined,
    }
    await assert.rejects(
      extract({ cwd, fs: withoutRm, input: truncated }),
      { tarCode: 'TAR_ABORT' },
    )
    assert.deepEqual(nodeFs.readdirSync(cwd), [])
  })

  test('a directory that is not empty is not replaced', async () => {
    const cwd = testdir({ keep: 'x' })
    await assert.rejects(
      extract({ cwd, fs: nodeFsPromises, input: truncated }),
      { tarCode: 'TAR_ABORT' },
    )
    assert(nodeFs.readdirSync(cwd).includes('keep'))
  })

  test('a cleanup error does not hide the archive error', async () => {
    const cwd = testdir({})
    const { fs } = hookFs()
    const badRm = {
      ...fs,
      readdir: (path: string) => nodeFsPromises.readdir(path),
      rm: async () => {
        throw new Error('no rm')
      },
    }
    await assert.rejects(extract({ cwd, fs: badRm, input: truncated }), {
      tarCode: 'TAR_ABORT',
    })
    assert.deepEqual(nodeFs.readdirSync(cwd), [])
  })

  test('a commit error rejects and cleans the tree', async () => {
    const cwd = testdir({})
    const { fs: hooked } = hookFs({
      rename: () => {
        throw new Error('no rename')
      },
    })
    const fs = {
      ...hooked,
      readdir: (path: string) => nodeFsPromises.readdir(path),
    }
    await assert.rejects(extract({ cwd, fs, input: one }), {
      message: 'no rename',
    })
    assert.deepEqual(nodeFs.readdirSync(cwd), [])
  })

  test(
    'no temporary directory is used at a file system root',
    {
      skip: isWindows && 'a root is not a directory path in this test',
    },
    async () => {
      const cwd = rootOf(process.cwd())
      await assert.rejects(
        extract({
          cwd,
          fs: nodeFsPromises,
          input: new Uint8Array(1024),
        }),
        { tarCode: 'TAR_BAD_ARCHIVE' },
      )
    },
  )
})

describe('an entry that replaces another entry is reported', () => {
  const input = makeTar([
    ...file('same', 'first'),
    ...file('same', 'second'),
    '',
    '',
  ])

  test('the second entry is written, with a warning', async () => {
    const cwd = testdir({})
    const warnings: [string, string][] = []
    await extract({
      cwd,
      fs: nodeFsPromises,
      input,
      onwarn: (code, message) => warnings.push([code, message]),
    })
    assert.deepEqual(warnings, [
      ['TAR_ENTRY_ERROR', 'duplicate path: same'],
    ])
    assert.equal(nodeFs.readFileSync(cwd + '/same', 'utf8'), 'second')
  })

  test('the warning can stop the extraction', async () => {
    const cwd = testdir({})
    const poop = new Error('poop')
    await assert.rejects(
      extract({
        cwd,
        fs: nodeFsPromises,
        input,
        onwarn: (_code, message) => {
          if (/duplicate/.test(message)) throw poop
        },
      }),
      { message: 'poop' },
    )
  })
})

describe('the default Node extraction', () => {
  test('a damaged archive rejects', async () => {
    const dir = testdir({ 'cut.tgz': truncated, out: {} })
    await assert.rejects(
      tar.extract({ cwd: dir + '/out', file: dir + '/cut.tgz' }),
      { tarCode: 'TAR_ABORT' },
    )
    assert.deepEqual(nodeFs.readdirSync(dir + '/out'), [])
  })

  test('an ArrayBuffer and an iterable input', async () => {
    const dir = testdir({ a: {}, b: {}, c: {}, d: {}, e: {} })
    const buffer = one.buffer.slice(
      one.byteOffset,
      one.byteOffset + one.byteLength,
    )
    await tar.extract({ cwd: dir + '/a', input: buffer })
    await tar.extract({ cwd: dir + '/b', input: [one] })
    await tar.extract({ cwd: dir + '/c', input: new Blob([one]) })
    await tar.extract({
      cwd: dir + '/d',
      input: one,
      onEntry: () => {},
    })
    await tar.extract({
      cwd: dir + '/e',
      input: one,
      fs: nodeFs.promises,
    })
    for (const name of ['a', 'b', 'c', 'd', 'e']) {
      assert.equal(nodeFs.readFileSync(`${dir}/${name}/one`, 'utf8'), '1')
    }
  })
})

test('a temporary directory that cannot be made is not used', async () => {
  const cwd = testdir({})
  const { fs: hooked } = hookFs({
    mkdir: path => {
      if (String(path).includes('/.tar-')) throw new Error('no stage')
    },
  })
  const fs = {
    ...hooked,
    readdir: (path: string) => nodeFsPromises.readdir(path),
  }
  await extract({ cwd, fs, input: one })
  assert.equal(nodeFs.readFileSync(cwd + '/one', 'utf8'), '1')
})
