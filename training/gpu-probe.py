#!/usr/bin/env python3
"""Detect installed AMD compute backend and verify one tiny real GPU kernel.

    python3 gpu-probe.py              # 257-element float32 vector addition
    python3 gpu-probe.py --info-only  # query only

Runs on the local host. A sandbox that hides /dev/kfd may report no device;
that does not prove a host driver failure. No installation is performed.
"""
import argparse
import ctypes as C
import json
import math
import sys
import time

from hip_runtime import HIPRuntime

SOURCE = r'''
extern "C" __global__ void zilch_probe_add(const float *a, const float *b, float *out, int n) {
    const int index = blockIdx.x * blockDim.x + threadIdx.x;
    if (index < n) out[index] = a[index] + b[index];
}
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--device", type=int, default=0)
    parser.add_argument("--info-only", action="store_true")
    args = parser.parse_args()
    started = time.perf_counter()
    report = {"ok": False, "backend": "native-hip", "kernelVerified": False}
    try:
        with HIPRuntime(args.device) as hip:
            report.update(hip.info)
            report["hipAvailable"] = True
            if not args.info_only:
                _, function = hip.compile(SOURCE, "zilch_probe_add")
                n = 257  # More than one workgroup; fewer than four kilobytes.
                a = [C.c_float(i * 0.25).value for i in range(n)]
                b = [C.c_float(-i * 0.1).value for i in range(n)]
                expected = [C.c_float(x + y).value for x, y in zip(a, b)]
                a_device, b_device = hip.upload(a), hip.upload(b)
                out_device = hip.alloc(n * C.sizeof(C.c_float))
                launched = time.perf_counter()
                hip.launch(function, [a_device, b_device, out_device, C.c_int(n)], grid=(n + 127) // 128, block=128)
                hip.synchronize()
                output = hip.read(out_device, n)
                maximum_error = max(abs(x - y) for x, y in zip(output, expected))
                if not all(math.isfinite(x) for x in output) or maximum_error > 1e-5:
                    raise RuntimeError(f"GPU result mismatch: maximum absolute error {maximum_error}")
                report.update({"kernelVerified": True, "elements": n,
                    "maxAbsoluteError": maximum_error, "resultSample": output[:8],
                    "kernelAndReadSeconds": round(time.perf_counter() - launched, 6),
                    "compilerLog": hip.last_compile_log.strip()})
            report["ok"] = True
    except Exception as error:
        report["error"] = f"{type(error).__name__}: {error}"
    report["seconds"] = round(time.perf_counter() - started, 6)
    print(json.dumps(report, indent=2))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
