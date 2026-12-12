// Rigare AI Agent — macOS の CPU ダイ温度を読む小さなヘルパー。
//
// なぜ必要か:
//   macOS には、権限なしに CPU 温度を読む公開 API が無い。
//   ioreg には温度センサのノードは見えるが値が入らず、powermetrics は sudo を要求する。
//   唯一の手段が IOHIDEventSystemClient で、これは IOKit の非公開シンボルである。
//
// 方針:
//   リンク時依存を作らないよう dlopen/dlsym で引く。シンボルが無い OS では
//   静かに失敗して終わる (呼び出し側は温度を表示しないだけ)。読み取り専用で、
//   ネットワークには一切出ない。
//
// 使い方:  raa-mac-temp          → CPU ダイ温度を 1 行 (例 "47.3")
//          raa-mac-temp --all    → センサ名と値の一覧 (調査用)
// 失敗時は stderr に理由を出して exit 1。

import Foundation

let kTemperatureType: Int64 = 15
let kFieldBase: Int32 = Int32(kTemperatureType << 16)

typealias CreateFn   = @convention(c) (CFAllocator?) -> CFTypeRef?
typealias MatchFn    = @convention(c) (CFTypeRef, CFDictionary) -> Void
typealias ServicesFn = @convention(c) (CFTypeRef) -> CFArray?
typealias PropFn     = @convention(c) (CFTypeRef, CFString) -> CFTypeRef?
typealias EventFn    = @convention(c) (CFTypeRef, Int64, Int32, Int64) -> CFTypeRef?
typealias FloatFn    = @convention(c) (CFTypeRef, Int32) -> Double

func die(_ m: String) -> Never {
    FileHandle.standardError.write((m + "\n").data(using: .utf8)!)
    exit(1)
}

guard let lib = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_NOW) else {
    die("IOKit unavailable")
}
func sym<T>(_ name: String, _ type: T.Type) -> T? {
    guard let p = dlsym(lib, name) else { return nil }
    return unsafeBitCast(p, to: type)
}
guard let create   = sym("IOHIDEventSystemClientCreate",   CreateFn.self),
      let setMatch = sym("IOHIDEventSystemClientSetMatching", MatchFn.self),
      let services = sym("IOHIDEventSystemClientCopyServices", ServicesFn.self),
      let copyProp = sym("IOHIDServiceClientCopyProperty",  PropFn.self),
      let copyEvt  = sym("IOHIDServiceClientCopyEvent",     EventFn.self),
      let getFloat = sym("IOHIDEventGetFloatValue",         FloatFn.self)
else { die("IOHID symbols unavailable on this OS") }

guard let client = create(kCFAllocatorDefault) else { die("cannot create HID client") }
// PrimaryUsagePage 0xff00 / PrimaryUsage 5 = Apple の温度センサ群
setMatch(client, ["PrimaryUsagePage": 0xff00, "PrimaryUsage": 5] as CFDictionary)

guard let list = services(client) as? [CFTypeRef], !list.isEmpty else { die("no temperature sensors") }

var readings: [(name: String, value: Double)] = []
for service in list {
    let name = (copyProp(service, "Product" as CFString) as? String) ?? ""
    guard let event = copyEvt(service, kTemperatureType, 0, 0) else { continue }
    let v = getFloat(event, kFieldBase)
    guard v > 0, v < 150 else { continue }   // 明らかな異常値は捨てる
    readings.append((name, v))
}
if readings.isEmpty { die("no usable reading") }

if CommandLine.arguments.contains("--all") {
    for r in readings.sorted(by: { $0.value > $1.value }) {
        print(String(format: "%@\t%.1f", r.name, r.value))
    }
    exit(0)
}

// CPU ダイ温度を代表値にする。Apple Silicon は "PMU tdie*"、Intel は "TC0D"/"TCXC" 等。
// 複数コアぶんあるので最も高いものを採る。平均だと実態より低く見え、
// 熱の問題 (1 コアだけ張り付く等) を見落とすため。
func pick(_ match: (String) -> Bool) -> [Double] {
    readings.filter { match($0.name.lowercased()) }.map { $0.value }
}
var target = pick { $0.contains("tdie") }
if target.isEmpty { target = pick { $0.hasPrefix("tc") || $0.contains("cpu") || $0.contains("core") } }
if target.isEmpty { target = readings.map { $0.value } }   // 最後の手段: 全センサ

print(String(format: "%.1f", target.max() ?? 0))
