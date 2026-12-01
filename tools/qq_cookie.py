"""从 QQ 浏览器的 Cookies 数据库导出 danbooru 相关密文（配合 refresh-danbooru-cookie.ps1 使用）。

用法：
  python qq_cookie.py --db <Cookies 副本> --local-state <Local State> --out <dump.json>
"""
import argparse
import base64
import ctypes
import json
import sqlite3


class DATA_BLOB(ctypes.Structure):
    _fields_ = [("cbData", ctypes.c_uint32), ("pbData", ctypes.POINTER(ctypes.c_char))]


def dpapi_unprotect(data: bytes) -> bytes:
    buf = ctypes.create_string_buffer(data, len(data))
    blob_in = DATA_BLOB(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
    blob_out = DATA_BLOB()
    ok = ctypes.windll.crypt32.CryptUnprotectData(
        ctypes.byref(blob_in), None, None, None, None, 0, ctypes.byref(blob_out)
    )
    if not ok:
        raise OSError("CryptUnprotectData 失败: %d" % ctypes.GetLastError())
    try:
        return ctypes.string_at(blob_out.pbData, blob_out.cbData)
    finally:
        ctypes.windll.kernel32.LocalFree(blob_out.pbData)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", required=True)
    ap.add_argument("--local-state", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    state = json.load(open(args.local_state, "r", encoding="utf-8"))
    enc_key = base64.b64decode(state.get("os_crypt", {}).get("encrypted_key", ""))
    if enc_key[:5] != b"DPAPI":
        raise SystemExit("Local State 的密钥不是 DPAPI 前缀，无法解密")
    master = dpapi_unprotect(enc_key[5:])

    con = sqlite3.connect(args.db)
    con.text_factory = bytes
    rows = con.execute(
        "SELECT host_key, name, encrypted_value FROM cookies "
        "WHERE host_key LIKE '%donmai%' OR host_key LIKE '%danbooru%'"
    ).fetchall()

    dump = {
        "master": master.hex(),
        "rows": [
            {
                "host": r[0].decode("utf-8", "replace"),
                "name": r[1].decode("utf-8", "replace"),
                "value_hex": r[2].hex(),
            }
            for r in rows
        ],
    }
    json.dump(dump, open(args.out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(f"已导出 {len(dump['rows'])} 条 cookie 密文 -> {args.out}")


if __name__ == "__main__":
    main()
