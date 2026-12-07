import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The data folder (ADR 0447, deploy/data-dir.sh), run in bash on folders of a temporary directory.
 * mount, umount, mountpoint and systemctl are stand-ins that write down what they were asked: a
 * "mounted" folder is one the stand-in mount took. What the script does to the folders, fstab, the
 * old copies and the units is real.
 */

const script = fileURLToPath(new URL("../deploy/data-dir.sh", import.meta.url));
const bash =
  process.platform === "win32" && existsSync("C:/Program Files/Git/bin/bash.exe")
    ? "C:/Program Files/Git/bin/bash.exe"
    : "bash";
// Git Bash reads C:\… as /c/…; fstab and the list take absolute POSIX paths.
const posix = (p: string) => p.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`);
const native = (p: string) =>
  process.platform === "win32" ? p.replace(/^\/([a-z])\//, (_, d: string) => `${d.toUpperCase()}:/`) : p;

function setUp() {
  // fstab takes no spaces: a temporary folder whose path has one (a Windows profile) gives way.
  const base = /\s/.test(tmpdir()) ? `${process.env.SystemDrive ?? "C:"}/tmp` : tmpdir();
  mkdirSync(base, { recursive: true });
  const root = posix(mkdtempSync(join(base, "data-dir-")));
  const sys = `${root}/sys`;
  const data = `${root}/data`;
  const etc = `${root}/etc`;
  for (const d of [sys, data, etc, `${root}/run`, `${root}/textfile`, `${root}/probe`, `${root}/units`, `${root}/sbin`])
    mkdirSync(native(d), { recursive: true });
  writeFileSync(native(`${etc}/fstab`), "UUID=1 / ext4 defaults 0 1\n");
  // A folder with data, an empty one, a missing one, one inside the first, one for lab nodes only.
  mkdirSync(native(`${sys}/storage/videos`), { recursive: true });
  writeFileSync(native(`${sys}/storage/videos/a.mp4`), "video");
  writeFileSync(native(`${sys}/storage/erasures.jsonl`), "{}\n");
  mkdirSync(native(`${sys}/empty`), { recursive: true });
  writeFileSync(
    native(`${root}/data-dirs.list`),
    [
      "# test list",
      "repo=portal",
      `${sys}/storage   portal      755 root:root  academy-* Academy-*`,
      `${sys}/empty     portal      755 root:root  docker.service`,
      `${sys}/missing   portal,lab  755 root:root  docling.service`,
      `${sys}/storage/videos portal 755 root:root  academy-*`,
      `${sys}/lab       lab         755 root:root  academy-lab-*`,
      "",
    ].join("\n"),
  );
  const run = (args: string, active = "academy-api.service academy-web.service") => {
    const lines = [
      `export ACADEMY_DATA_DIR_CONF=${etc}/data-dir.env ACADEMY_DATA_LISTS=${etc}/data-dir.d ACADEMY_DATA_MOVED=${etc}/data-dir.moved`,
      `export ACADEMY_FSTAB=${etc}/fstab ACADEMY_DATA_TEXTFILE="${root}/textfile ${root}/probe ${root}/nowhere" ACADEMY_DATA_LIST=${root}/data-dirs.list`,
      `export ACADEMY_DATA_UNITS=${root}/units ACADEMY_DATA_SBIN=${root}/sbin ACADEMY_DATA_RUN=${root}/run ACADEMY_ROLES=portal`,
      `. "${posix(script)}"`,
      `calls=${root}/calls`,
      `mount() { echo "mount $1" >> "$calls"; echo "$1" >> ${root}/mounted; }`,
      `umount() { echo "umount $1" >> "$calls"; grep -vxF "$1" ${root}/mounted > ${root}/mounted.new || true; mv ${root}/mounted.new ${root}/mounted; }`,
      `mountpoint() { [ "$1" = -q ] && shift; [ -f ${root}/mounted ] && grep -qxF "$1" ${root}/mounted; }`,
      `systemctl() {`,
      `  case $1 in`,
      `    list-units) for u in ${active}; do for p in "\${@:6}"; do case $u in $p) echo "$u loaded active running"; break ;; esac; done; done ;;`,
      `    is-active) return 0 ;;`,
      `    daemon-reload | enable) ;;`,
      `    *) echo "systemctl $*" >> "$calls" ;;`,
      `  esac`,
      `}`,
      `flock() { return 0; }`,
      `need_root() { :; }`,
      `need_rsync() { :; }`,
      `main ${args}`,
      `echo "rc=$?"`,
    ];
    const r = spawnSync(bash, ["-c", lines.join("\n")], { encoding: "utf8" });
    return { out: `${r.stdout}${r.stderr}`, rc: /rc=(\d+)/.exec(r.stdout)?.[1] ?? "exit" };
  };
  const read = (p: string) => (existsSync(native(p)) ? readFileSync(native(p), "utf8") : null);
  const exists = (p: string) => existsSync(native(p));
  const ls = (p: string) => readdirSync(native(p)).sort();
  const write = (p: string, s: string) => writeFileSync(native(p), s);
  return { root, sys, data, etc, run, read, exists, ls, write };
}

const bindLine = (data: string, p: string) =>
  `${data}${p} ${p} none bind,nofail,x-systemd.requires-mounts-for=${data} 0 0`;

// Git Bash on Windows starts every process slowly: one test runs the script several times.
describe("data folder (deploy/data-dir.sh)", { timeout: 90_000 }, () => {
  it("binds new and empty folders, leaves a folder with data and says how it moves", () => {
    const s = setUp();
    const r = s.run(`apply ${s.data}`);
    expect(r.rc).toBe("0");
    expect(s.read(`${s.etc}/data-dir.env`)).toContain(`DATA_DIR=${s.data}\n`);
    const fstab = s.read(`${s.etc}/fstab`)!;
    expect(fstab).toContain(bindLine(s.data, `${s.sys}/empty`));
    expect(fstab).toContain(bindLine(s.data, `${s.sys}/missing`));
    expect(fstab).not.toContain(`${s.sys}/storage `);
    // The lab node's folder isn't this machine's.
    expect(fstab).not.toContain(`${s.sys}/lab `);
    expect(s.read(`${s.etc}/data-dir.d/portal.list`)).not.toContain(`${s.sys}/lab `);
    expect(s.exists(`${s.data}${s.sys}/missing`)).toBe(true);
    expect(s.exists(`${s.sys}/missing`)).toBe(true);
    expect(r.out).toMatch(
      /!! these folders still hold their data on the system disk: \S+\/sys\/storage\. Move them once/,
    );
    // The old fstab is kept once.
    expect(s.read(`${s.etc}/fstab.before-data-dir`)).toBe("UUID=1 / ext4 defaults 0 1\n");
    // Again: nothing new.
    expect(s.run(`apply`).rc).toBe("0");
    expect(s.read(`${s.etc}/fstab`)).toBe(fstab);
  });

  it("does nothing without a data folder", () => {
    const s = setUp();
    const r = s.run("apply");
    expect(r.rc).toBe("0");
    expect(r.out).toContain("data folder: none");
    expect(s.read(`${s.etc}/fstab`)).toBe("UUID=1 / ext4 defaults 0 1\n");
  });

  it("refuses a data folder that isn't there or that fstab can't take", () => {
    const s = setUp();
    expect(s.run(`apply ${s.root}/nowhere`).out).toContain("doesn't exist: mount the data disk there first");
    expect(s.run(`apply "${s.root}/with space"`).out).toContain("isn't a folder fstab can take");
  });

  it("moves a folder with data once: stopped, copied, checked, switched, started, the old copy kept", () => {
    const s = setUp();
    s.run(`apply ${s.data}`);
    const r = s.run("move --yes");
    expect(r.rc).toBe("0");
    const p = `${s.sys}/storage`;
    expect(s.read(`${s.data}${p}/videos/a.mp4`)).toBe("video");
    expect(s.read(`${s.data}${p}/erasures.jsonl`)).toBe("{}\n");
    expect(s.read(`${p}.before-data-dir/videos/a.mp4`)).toBe("video");
    // The folder beneath the mount is empty; the folder inside it moved with it.
    expect(s.ls(p)).toEqual([]);
    const fstab = s.read(`${s.etc}/fstab`)!;
    expect(fstab).toContain(bindLine(s.data, p));
    expect(fstab).not.toContain(`${p}/videos `);
    const calls = s.read(`${s.root}/calls`)!;
    expect(calls.indexOf("systemctl stop academy-api.service academy-web.service")).toBeGreaterThan(-1);
    expect(calls.indexOf(`mount ${p}\n`)).toBeGreaterThan(calls.indexOf("systemctl stop"));
    expect(calls.indexOf("systemctl start academy-api.service academy-web.service")).toBeGreaterThan(
      calls.indexOf(`mount ${p}\n`),
    );
    expect(s.read(`${s.etc}/data-dir.moved`)).toMatch(new RegExp(`^${p} ${p}\\.before-data-dir \\d{4}-`));
    expect(r.out).toContain("confirm");
    // Once only.
    expect(s.run("move --yes").out).toContain("nothing to move");
  });

  it("copies nothing over a data folder that holds something already", () => {
    const s = setUp();
    mkdirSync(native(`${s.data}${s.sys}/storage`), { recursive: true });
    s.write(`${s.data}${s.sys}/storage/other`, "x");
    const r = s.run(`move ${s.data} --yes`);
    expect(r.out).toContain("isn't empty: nothing is copied over what is there");
    expect(s.read(`${s.root}/calls`) ?? "").not.toContain("systemctl stop");
    expect(s.exists(`${s.sys}/storage.before-data-dir`)).toBe(false);
  });

  it("asks before it stops anything, and without a terminal wants --yes", () => {
    const s = setUp();
    const r = s.run(`move ${s.data}`);
    expect(r.out).toContain("run it with --yes");
    expect(s.read(`${s.root}/calls`) ?? "").not.toContain("systemctl stop");
  });

  it("goes back to the old copy with what was written since", () => {
    const s = setUp();
    s.run(`move ${s.data} --yes`);
    const p = `${s.sys}/storage`;
    s.write(`${s.data}${p}/new.txt`, "written after the move");
    const r = s.run("undo --yes");
    expect(r.rc).toBe("0");
    expect(s.read(`${p}/new.txt`)).toBe("written after the move");
    expect(s.read(`${p}/videos/a.mp4`)).toBe("video");
    expect(s.exists(`${p}.before-data-dir`)).toBe(false);
    expect(s.read(`${s.etc}/fstab`)).not.toContain(`${p} `);
    expect(s.read(`${s.etc}/data-dir.moved`)).toBe("");
  });

  it("deletes the old copies only when confirmed, and only of mounted folders", () => {
    const s = setUp();
    s.run(`move ${s.data} --yes`);
    const p = `${s.sys}/storage`;
    expect(s.run("confirm").out).toContain("run it with --yes");
    expect(s.exists(`${p}.before-data-dir`)).toBe(true);
    const r = s.run("confirm --yes");
    expect(r.rc).toBe("0");
    expect(s.exists(`${p}.before-data-dir`)).toBe(false);
    expect(s.read(`${s.data}${p}/videos/a.mp4`)).toBe("video");
    expect(s.read(`${s.etc}/data-dir.moved`)).toBe("");
  });

  it("reports each folder's size and place and the free space for the fleet agent", () => {
    const s = setUp();
    s.run(`move ${s.data} --yes`);
    const r = s.run("report");
    expect(r.rc).toBe("0");
    const prom = s.read(`${s.root}/textfile/academy_data_dirs.prom`)!;
    expect(prom).toContain(`academy_data_folder_on_data_dir{folder="${s.sys}/storage"} 1`);
    expect(prom).toContain(`academy_data_folder_on_data_dir{folder="${s.sys}/storage/videos"} 1`);
    expect(prom).toMatch(new RegExp(`academy_data_folder_bytes\\{folder="${s.sys}/storage"\\} \\d+`));
    expect(prom).toMatch(new RegExp(`academy_data_dir_free_bytes\\{data_dir="${s.data}"\\} \\d+`));
    expect(prom).toMatch(/academy_data_dir_free_bytes\{data_dir="\/"\} \d+/);
    // The same into the server probe's folder too (ADR 0446); a folder that isn't there is left out.
    expect(s.read(`${s.root}/probe/academy_data_dirs.prom`)).toBe(prom);
    expect(s.exists(`${s.root}/nowhere`)).toBe(false);
    expect(s.ls(`${s.root}/probe`)).toEqual(["academy_data_dirs.prom"]);
    // Its timer, set up by apply.
    expect(s.read(`${s.root}/units/academy-data-dir-report.timer`)).toContain("OnUnitActiveSec=1h");
    expect(s.read(`${s.root}/units/academy-data-dir-report.service`)).toContain(
      `ExecStart=${s.root}/sbin/academy-data-dir report`,
    );
  });
});
