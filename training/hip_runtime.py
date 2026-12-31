"""Small native AMD HIP/HIPRTC bridge; standard-library Python only.

No driver install, framework download, GPU reset, or environment override is
performed. Source is compiled for the architecture actually reported by HIP.
API signatures: ROCm/HIP include/hip/hip_runtime_api.h and HIPRTC's C API.
"""
from __future__ import annotations

import ctypes as C
import ctypes.util
import re


class HIPError(RuntimeError):
    pass


class HIPRuntime:
    """Owns a single process's HIP buffers and compiled modules.

    alloc(nbytes) -> c_void_p
    upload(values, ptr=None, ctype=c_float) -> c_void_p
    read(ptr, count, ctype=c_float) -> list
    compile(source, kernelname) -> (module, function)
    launch(function, args, grid, block); synchronize(); free(ptr); close()

    Kernel arguments should be ctypes values, particularly c_void_p buffers.
    Python ints/floats are converted to c_int/c_float for convenience. The
    caller is responsible for matching kernel argument types exactly.
    """

    def __init__(self, device: int = 0):
        self.buffers = {}
        self.modules = []
        self.closed = False
        self.last_compile_log = ""
        self.hip_library = ctypes.util.find_library("amdhip64")
        self.rtc_library = ctypes.util.find_library("hiprtc")
        if not self.hip_library:
            raise HIPError("Installed AMD HIP runtime libamdhip64 was not found")
        if not self.rtc_library:
            raise HIPError("Installed HIP runtime compiler libhiprtc was not found")
        self.hip = C.CDLL(self.hip_library)
        self.rtc = C.CDLL(self.rtc_library)
        self._bind()
        self._check(self.hip.hipInit(0), "hipInit")
        device_count = C.c_int()
        self._check(self.hip.hipGetDeviceCount(C.byref(device_count)), "hipGetDeviceCount")
        if not 0 <= device < device_count.value:
            raise HIPError(f"Device {device} is unavailable; HIP reports {device_count.value} devices")
        self._check(self.hip.hipSetDevice(device), "hipSetDevice")
        name = C.create_string_buffer(256)
        self._check(self.hip.hipDeviceGetName(name, len(name), device), "hipDeviceGetName")
        # HIP's R0600 ABI puts gcnArchName in a property struct smaller than
        # this scratch buffer. Read its NUL-terminated architecture string
        # without depending on the many CUDA compatibility field offsets.
        properties = C.create_string_buffer(16384)
        self._check(self.hip.hipGetDevicePropertiesR0600(properties, device), "hipGetDevicePropertiesR0600")
        architectures = re.findall(rb"(?:^|\x00)(gfx[0-9a-z]+(?::[a-zA-Z0-9+-]+)*)\x00", properties.raw)
        if len(architectures) != 1:
            raise HIPError("Could not uniquely read gcnArchName from HIP device properties")
        architecture = architectures[0].decode("ascii")
        self.architecture = architecture
        self.gfx = architecture.split(":", 1)[0]
        runtime_version, driver_version = C.c_int(), C.c_int()
        self._check(self.hip.hipRuntimeGetVersion(C.byref(runtime_version)), "hipRuntimeGetVersion")
        self._check(self.hip.hipDriverGetVersion(C.byref(driver_version)), "hipDriverGetVersion")
        memory = C.c_size_t()
        self._check(self.hip.hipDeviceTotalMem(C.byref(memory), device), "hipDeviceTotalMem")
        rtc_major, rtc_minor = C.c_int(), C.c_int()
        self._rtc_check(self.rtc.hiprtcVersion(C.byref(rtc_major), C.byref(rtc_minor)), "hiprtcVersion")
        self.info = {
            "backend": "native-hip", "device": device, "deviceCount": device_count.value,
            "name": name.value.decode("utf-8", errors="replace"),
            "architecture": architecture, "gfx": self.gfx,
            "hipRuntimeVersion": runtime_version.value, "hipDriverVersion": driver_version.value,
            "hiprtcVersion": f"{rtc_major.value}.{rtc_minor.value}",
            "totalMemoryBytes": memory.value,
            "libraries": {"hip": self.hip_library, "hiprtc": self.rtc_library},
        }

    @staticmethod
    def _function(library, name, argtypes, restype=C.c_int):
        function = getattr(library, name)
        function.argtypes = argtypes
        function.restype = restype
        return function

    def _bind(self):
        V, I, U, S = C.c_void_p, C.c_int, C.c_uint, C.c_size_t
        PV, PI, PS, PC = C.POINTER(V), C.POINTER(I), C.POINTER(S), C.POINTER(C.c_char_p)
        signatures = {
            "hipInit": [U], "hipGetDeviceCount": [PI], "hipSetDevice": [I],
            "hipDeviceGetName": [V, I, I], "hipGetDevicePropertiesR0600": [V, I],
            "hipRuntimeGetVersion": [PI], "hipDriverGetVersion": [PI], "hipDeviceTotalMem": [PS, I],
            "hipMalloc": [PV, S], "hipFree": [V], "hipMemcpy": [V, V, S, I],
            "hipModuleLoadData": [PV, V], "hipModuleGetFunction": [PV, V, C.c_char_p],
            "hipModuleUnload": [V], "hipDeviceSynchronize": [],
            "hipModuleLaunchKernel": [V, U, U, U, U, U, U, U, V, PV, PV],
        }
        for name, arguments in signatures.items():
            self._function(self.hip, name, arguments)
        self._function(self.hip, "hipGetErrorString", [I], C.c_char_p)
        rtc_signatures = {
            "hiprtcVersion": [PI, PI], "hiprtcCreateProgram": [PV, C.c_char_p, C.c_char_p, I, PC, PC],
            "hiprtcCompileProgram": [V, I, PC], "hiprtcGetProgramLogSize": [V, PS],
            "hiprtcGetProgramLog": [V, V], "hiprtcGetCodeSize": [V, PS],
            "hiprtcGetCode": [V, V], "hiprtcDestroyProgram": [PV],
        }
        for name, arguments in rtc_signatures.items():
            self._function(self.rtc, name, arguments)
        self._function(self.rtc, "hiprtcGetErrorString", [I], C.c_char_p)

    def _check(self, code, operation):
        if code:
            description = self.hip.hipGetErrorString(code).decode("utf-8", errors="replace")
            raise HIPError(f"{operation}: {description} ({code})")

    def _rtc_check(self, code, operation):
        if code:
            description = self.rtc.hiprtcGetErrorString(code).decode("utf-8", errors="replace")
            raise HIPError(f"{operation}: {description} ({code})")

    def _open(self):
        if self.closed:
            raise HIPError("HIPRuntime has been closed")

    def alloc(self, nbytes: int):
        self._open()
        if nbytes <= 0:
            raise ValueError("Allocation must contain at least one byte")
        pointer = C.c_void_p()
        self._check(self.hip.hipMalloc(C.byref(pointer), nbytes), "hipMalloc")
        self.buffers[pointer.value] = (pointer, nbytes)
        return pointer

    def upload(self, values, ptr=None, ctype=C.c_float):
        self._open()
        values = list(values)
        host = (ctype * len(values))(*values)
        nbytes = C.sizeof(host)
        if ptr is None:
            ptr = self.alloc(nbytes)
        allocated = self.buffers.get(ptr.value)
        if allocated is None or allocated[1] < nbytes:
            raise ValueError("Upload exceeds this runtime's allocated buffer")
        self._check(self.hip.hipMemcpy(ptr, host, nbytes, 1), "hipMemcpy HostToDevice")
        return ptr

    def read(self, ptr, count: int, ctype=C.c_float):
        self._open()
        if count < 0:
            raise ValueError("Read count cannot be negative")
        host = (ctype * count)()
        allocated = self.buffers.get(ptr.value)
        if allocated is None or allocated[1] < C.sizeof(host):
            raise ValueError("Read exceeds this runtime's allocated buffer")
        self._check(self.hip.hipMemcpy(host, ptr, C.sizeof(host), 2), "hipMemcpy DeviceToHost")
        return list(host)

    def free(self, ptr):
        if ptr.value not in self.buffers:
            raise ValueError("Buffer was not allocated by this runtime or already freed")
        self._check(self.hip.hipFree(ptr), "hipFree")
        del self.buffers[ptr.value]

    def compile(self, source: str, kernelname: str, options=()):
        self._open()
        program = C.c_void_p()
        self._rtc_check(self.rtc.hiprtcCreateProgram(C.byref(program), source.encode(),
            b"zilch-local-kernel.hip", 0, None, None), "hiprtcCreateProgram")
        try:
            # Detect hardware; never masquerade as a different ROCm GPU.
            compile_options = [f"--gpu-architecture={self.gfx}", "-std=c++17", *options]
            encoded_options = [o.encode() for o in compile_options]
            option_array = (C.c_char_p * len(encoded_options))(*encoded_options)
            result = self.rtc.hiprtcCompileProgram(program, len(encoded_options), option_array)
            log_size = C.c_size_t()
            self._rtc_check(self.rtc.hiprtcGetProgramLogSize(program, C.byref(log_size)), "hiprtcGetProgramLogSize")
            log = C.create_string_buffer(max(1, log_size.value))
            self._rtc_check(self.rtc.hiprtcGetProgramLog(program, log), "hiprtcGetProgramLog")
            self.last_compile_log = log.value.decode("utf-8", errors="replace")
            if result:
                try:
                    self._rtc_check(result, "hiprtcCompileProgram")
                except HIPError as error:
                    raise HIPError(f"{error}\n{self.last_compile_log[:8000]}") from error
            code_size = C.c_size_t()
            self._rtc_check(self.rtc.hiprtcGetCodeSize(program, C.byref(code_size)), "hiprtcGetCodeSize")
            code = C.create_string_buffer(code_size.value)
            self._rtc_check(self.rtc.hiprtcGetCode(program, code), "hiprtcGetCode")
            module, function = C.c_void_p(), C.c_void_p()
            self._check(self.hip.hipModuleLoadData(C.byref(module), code), "hipModuleLoadData")
            self.modules.append(module)
            self._check(self.hip.hipModuleGetFunction(C.byref(function), module, kernelname.encode()), "hipModuleGetFunction")
            return module, function
        finally:
            self._rtc_check(self.rtc.hiprtcDestroyProgram(C.byref(program)), "hiprtcDestroyProgram")

    @staticmethod
    def _dimensions(value):
        dimensions = (value, 1, 1) if isinstance(value, int) else tuple(value)
        if len(dimensions) != 3 or any(not isinstance(n, int) or n < 1 for n in dimensions):
            raise ValueError("Kernel dimensions must be a positive integer or three positive integers")
        return dimensions

    def launch(self, function, args, grid, block, shared_bytes=0):
        self._open()
        values = [C.c_int(a) if isinstance(a, int) else C.c_float(a) if isinstance(a, float) else a for a in args]
        pointers = (C.c_void_p * len(values))(*(C.cast(C.byref(value), C.c_void_p) for value in values))
        grid, block = self._dimensions(grid), self._dimensions(block)
        self._check(self.hip.hipModuleLaunchKernel(function, *grid, *block, shared_bytes, None, pointers, None), "hipModuleLaunchKernel")

    def synchronize(self):
        self._open()
        self._check(self.hip.hipDeviceSynchronize(), "hipDeviceSynchronize")

    def close(self):
        if self.closed:
            return
        # Free only this process's allocations/modules. Never reset the GPU.
        errors = []
        for pointer, _ in list(self.buffers.values()):
            try:
                self.free(pointer)
            except HIPError as error:
                errors.append(str(error))
        for module in reversed(self.modules):
            try:
                self._check(self.hip.hipModuleUnload(module), "hipModuleUnload")
            except HIPError as error:
                errors.append(str(error))
        self.modules.clear()
        self.closed = True
        if errors:
            raise HIPError("; ".join(errors))

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        self.close()

