import path from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
import path from "node:path";

const mocks = vi.hoisted(() => ({
  execSync: vi.fn(() => { throw new Error("not found"); }),
  execFile: vi.fn(() => ({ toString: () => "[object Object]" })),
  execFileSync: vi.fn(() => Buffer.from(JSON.stringify([
    { name: "headroom-ai", version: "0.26.0" },
    { name: "tree-sitter", version: "0.25.0" },
  ]))),
}));

const realpathSync = vi.hoisted(() => vi.fn(() => { throw new Error("not found"); }));

vi.mock("node:fs", () => ({ realpathSync }));

vi.mock("child_process", () => ({
  execSync: mocks.execSync,
  execFile: mocks.execFile,
  execFileSync: mocks.execFileSync,
}));

import { findPython310, getHeadroomStatus, getInstalledHeadroomExtras, isLoopbackHeadroomUrl } from "../../src/lib/headroom/detect.js";

afterEach(() => {
  vi.clearAllMocks();
  realpathSync.mockReset().mockImplementation(() => { throw new Error("not found"); });
});

describe("headroom detect", () => {
  it("detects installed headroom version and extras from pip list", () => {
    const result = getInstalledHeadroomExtras("python3");

    expect(mocks.execFileSync).toHaveBeenCalledWith(
      "python3",
      ["-m", "pip", "list", "--format=json", "--disable-pip-version-check"],
      expect.objectContaining({ windowsHide: true, timeout: 8000 }),
    );
    expect(result).toEqual({
      installed: true,
      version: "0.26.0",
      extras: { code: true, ml: false },
    });
  });

  it("prefers the interpreter that actually has headroom-ai installed", () => {
    const dir = path.join("/opt", "hr", "bin");
    const binPython = path.join(dir, process.platform === "win32" ? "python.exe" : "python3");
    mocks.execSync.mockReturnValue(Buffer.from(path.join(dir, "headroom")));
    mocks.execFileSync.mockImplementation((py, args) => {
      if (args[0] === "--version") return Buffer.from("Python 3.13.0");
      if (args.join(" ") === "-m pip show headroom-ai") {
        if (py === binPython) return Buffer.from("Name: headroom-ai\nVersion: 0.26.0\n");
        throw new Error(`not installed in ${py}`);
      }
      throw new Error(`unexpected execFileSync: ${py} ${args.join(" ")}`);
    });

    expect(findPython310()).toBe(binPython);
  });

  it("uses the pipx environment behind the Headroom executable symlink", () => {
    const link = path.join("/home/router", ".local", "bin", "headroom");
    const pipxBinary = path.join("/home/router", "pipx homes", "headroom-ai", "bin", "headroom");
    const pipxPython = path.join(path.dirname(pipxBinary), process.platform === "win32" ? "python.exe" : "python3");
    realpathSync.mockImplementation((bin) => {
      expect(bin).toBe(link);
      return pipxBinary;
    });
    mocks.execSync.mockReturnValue(Buffer.from(link));
    mocks.execFileSync.mockImplementation((candidate, args) => {
      if (args[0] === "--version") return Buffer.from("Python 3.13.0");
      if (candidate === pipxPython && args.join(" ") === "-m pip show headroom-ai") {
        return Buffer.from("Name: headroom-ai\nVersion: 0.26.0\n");
      }
      throw new Error("headroom-ai not installed in this interpreter");
    });

    expect(findPython310()).toBe(pipxPython);
    expect(mocks.execFileSync).toHaveBeenLastCalledWith(
      pipxPython, ["-m", "pip", "show", "headroom-ai"], expect.any(Object)
    );
  });

  it("keeps top-level installed flag true when extras are readable", async () => {
    global.fetch = vi.fn(async () => new Response("ok", { status: 200 }));
    mocks.execSync.mockReturnValue(Buffer.from("C:/Python/Scripts/headroom.exe\n"));
    mocks.execFileSync.mockImplementation((py, args) => {
      if (args[0] === "--version" && (py === "python3" || py === "python")) {
        return Buffer.from("Python 3.13.0");
      }
      if (py === "python3" && args.join(" ") === "-m pip show headroom-ai") throw new Error("not installed in python3");
      if (py === "python" && args.join(" ") === "-m pip show headroom-ai") return Buffer.from("Name: headroom-ai\nVersion: 0.26.0\n");
      if (py === "python" && args.join(" ").startsWith("-m pip list ")) return Buffer.from(JSON.stringify([
        { name: "headroom-ai", version: "0.26.0" },
        { name: "tree-sitter", version: "0.25.0" },
      ]));
      throw new Error(`unexpected execFileSync: ${py} ${args.join(" ")}`);
    });

    const status = await getHeadroomStatus("http://localhost:8787");

    expect(status.installed).toBe(true);
    expect(status.version).toBe("0.26.0");
    expect(status.extras).toEqual({ code: true, ml: false });
  });

  it("treats a reachable external proxy as running without local CLI", async () => {
    global.fetch = vi.fn(async () => new Response("ok", { status: 200 }));
    mocks.execSync.mockImplementation((cmd) => {
      if (String(cmd).includes("where") || String(cmd).includes("which")) throw new Error("not found");
      throw new Error("unexpected execSync");
    });
    mocks.execFileSync.mockImplementation(() => { throw new Error("pip unavailable"); });

    const status = await getHeadroomStatus("http://headroom:8787");

    expect(status.installed).toBe(false);
    expect(status.running).toBe(true);
    expect(status.localUrl).toBe(false);
    expect(status.canStart).toBe(false);
    expect(global.fetch).toHaveBeenCalledWith("http://headroom:8787/health", expect.any(Object));
  });

  it("recognizes loopback URLs for managed local mode", () => {
    expect(isLoopbackHeadroomUrl("http://localhost:8787")).toBe(true);
    expect(isLoopbackHeadroomUrl("http://127.0.0.1:8787")).toBe(true);
    expect(isLoopbackHeadroomUrl("http://headroom:8787")).toBe(false);
    expect(isLoopbackHeadroomUrl("not-a-url")).toBe(false);
  });
});
