import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { gitRepo, repoWithWorktree, tempFolder } from "../test-support"
import { mainCheckout, matchingFolder, samePath } from "./checkouts"

test("finds the main checkout of a worktree and of a folder in it, and leaves other folders as they are", () => {
  const { repo, worktree } = repoWithWorktree()
  expect(mainCheckout(repo.dir)).toBe(repo.dir)
  expect(samePath(mainCheckout(worktree), repo.dir)).toBe(true)
  expect(samePath(mainCheckout(join(worktree, "app")), join(repo.dir, "app"))).toBe(true)
  const plain = tempFolder("plain")
  expect(mainCheckout(plain)).toBe(plain)
  const broken = tempFolder("broken")
  writeFileSync(join(broken, ".git"), "not a link\n")
  expect(mainCheckout(broken)).toBe(broken)
})

test("matches a folder across checkouts of one repo, and not across repos", () => {
  const { repo, worktree } = repoWithWorktree()
  expect(matchingFolder(join(repo.dir, "app"), worktree)).toBe(join(worktree, "app"))
  expect(samePath(matchingFolder(join(worktree, "app"), repo.dir)!, join(repo.dir, "app"))).toBe(true)
  expect(matchingFolder(repo.dir, gitRepo({ "b.txt": "b\n" }).dir)).toBeUndefined()
  const plain = tempFolder("plain")
  expect(matchingFolder(plain, worktree)).toBeUndefined()
  expect(matchingFolder(repo.dir, plain)).toBeUndefined()
})
