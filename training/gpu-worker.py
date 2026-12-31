#!/usr/bin/env python3
"""GPU-only neural training worker. HIP forward, softmax, backprop and Adam.

The Bun process simulates dice and performs portable CPU inference. This worker
does every training calculation on the actual AMD GPU. No CPU fallback, external
framework, driver modification or persistent device access is installed.
"""
import ctypes as C
import json
import math
import signal
import sys
import time
from hip_runtime import HIPRuntime

SOURCE = r'''
extern "C" __global__ void mlp_forward(const float *x, const float *w, float *h,
                                       float *y, int n, int inputs, int hidden) {
  int sample = blockIdx.x * blockDim.x + threadIdx.x;
  if (sample >= n) return;
  int b = inputs * hidden, o = b + hidden;
  float result = w[o + hidden];
  for (int j = 0; j < hidden; ++j) {
    float z = w[b + j];
    for (int i = 0; i < inputs; ++i) z += w[j * inputs + i] * x[sample * inputs + i];
    float a = tanhf(z); h[sample * hidden + j] = a;
    result += w[o + j] * a;
  }
  y[sample] = result;
}
extern "C" __global__ void policy_delta(const float *logits, const float *values,
    const int *offsets, const int *selected, const float *reward,
    float *delta, float *value_delta, float *loss, int records, float entropy_coefficient) {
  int r = blockIdx.x * blockDim.x + threadIdx.x;
  if (r >= records) return;
  int begin = offsets[r], end = offsets[r + 1];
  float maximum = logits[begin];
  for (int a = begin + 1; a < end; ++a) maximum = fmaxf(maximum, logits[a]);
  float sum = 0;
  for (int a = begin; a < end; ++a) sum += expf(logits[a] - maximum);
  float entropy = 0;
  for (int a = begin; a < end; ++a) {
    float p = expf(logits[a] - maximum) / sum;
    if (p > 0) entropy -= p * logf(p);
  }
  float value = tanhf(values[r]), advantage = reward[r] - value;
  for (int a = begin; a < end; ++a) {
    float p = expf(logits[a] - maximum) / sum;
    delta[a] = advantage * (p - (a == begin + selected[r] ? 1.0f : 0.0f))
      + entropy_coefficient * p * ((p > 0 ? logf(p) : 0) + entropy);
  }
  value_delta[r] = (value - reward[r]) * (1 - value * value);
  float chosen = expf(logits[begin + selected[r]] - maximum) / sum;
  loss[r * 3] = -advantage * logf(fmaxf(chosen, 1e-30f));
  loss[r * 3 + 1] = 0.5f * (value - reward[r]) * (value - reward[r]);
  loss[r * 3 + 2] = entropy;
}
extern "C" __global__ void mlp_gradient(const float *w, const float *x,
    const float *h, const float *delta, float *g, int n, int inputs, int hidden, int policy) {
  int p = blockIdx.x * blockDim.x + threadIdx.x;
  int b = inputs * hidden, o = b + hidden, length = o + hidden + 1;
  if (p >= length) return;
  // A common policy logit bias cancels exactly in softmax. Avoid fp32 sum
  // residuals creating a spurious Adam update in this unidentifiable parameter.
  if (policy && p == length - 1) { g[p] = 0; return; }
  float result = 0;
  if (p < b) {
    int j = p / inputs, i = p % inputs;
    for (int s = 0; s < n; ++s) {
      float a = h[s * hidden + j];
      result += delta[s] * w[o + j] * (1 - a * a) * x[s * inputs + i];
    }
  } else if (p < o) {
    int j = p - b;
    for (int s = 0; s < n; ++s) {
      float a = h[s * hidden + j]; result += delta[s] * w[o + j] * (1 - a * a);
    }
  } else if (p < o + hidden) {
    int j = p - o;
    for (int s = 0; s < n; ++s) result += delta[s] * h[s * hidden + j];
  } else for (int s = 0; s < n; ++s) result += delta[s];
  g[p] = result;
}
extern "C" __global__ void gradient_scale(const float *g, float *scale, int length, int records) {
  if (blockIdx.x || threadIdx.x) return;
  float norm = 0;
  for (int p = 0; p < length; ++p) { float v = g[p] / records; norm += v * v; }
  scale[0] = fminf(1.0f, 1.0f / fmaxf(sqrtf(norm), 1e-30f)) / records;
}
extern "C" __global__ void adam_update(float *w, float *m, float *v, const float *g,
    const float *scale, int length, int step, float learning_rate) {
  int p = blockIdx.x * blockDim.x + threadIdx.x;
  if (p >= length) return;
  float gradient = g[p] * scale[0];
  m[p] = 0.9f * m[p] + 0.1f * gradient;
  v[p] = 0.999f * v[p] + 0.001f * gradient * gradient;
  float c1 = 1 - powf(0.9f, (float)step), c2 = 1 - powf(0.999f, (float)step);
  w[p] -= learning_rate * (m[p] / c1) / (sqrtf(v[p] / c2) + 1e-8f);
}
'''


def flatten(layer, prefix=""):
    return [v for key in ("w1", "b1", "w2", "b2") for v in layer[prefix + key]]


def split(values, inputs, hidden, prefix=""):
    result, offset = {}, 0
    for key, length in (("w1", inputs * hidden), ("b1", hidden), ("w2", hidden), ("b2", 1)):
        result[prefix + key] = values[offset:offset + length]
        offset += length
    return result


class GPUTrainer:
    def __init__(self):
        self.hip = HIPRuntime()
        self.layers = {}
        module, forward = self.hip.compile(SOURCE, "mlp_forward")
        self.kernels = {"mlp_forward": forward}
        for name in ("policy_delta", "mlp_gradient", "gradient_scale", "adam_update"):
            fn = C.c_void_p()
            self.hip._check(self.hip.hip.hipModuleGetFunction(C.byref(fn), module, name.encode()), "hipModuleGetFunction")
            self.kernels[name] = fn

    def launch(self, name, args, n=1, block=128):
        self.hip.launch(self.kernels[name], args, grid=(n + block - 1) // block, block=block)

    def init(self, network, optimizer):
        self.outer = {"inputSize": network["inputSize"], "hiddenSize": network["hiddenSize"]}
        for name in ("policy", "value"):
            w = network[name]; opt = optimizer[name]
            inputs, hidden = w["inputSize"], w["hiddenSize"]
            weights = flatten(w)
            if len(weights) != inputs * hidden + 2 * hidden + 1 or not all(math.isfinite(v) for v in weights):
                raise ValueError("Invalid neural weights")
            self.layers[name] = {"inputs": inputs, "hidden": hidden, "length": len(weights), "step": opt["t"],
                "weights": self.hip.upload(weights), "m": self.hip.upload(flatten(opt, "m")),
                "v": self.hip.upload(flatten(opt, "v"))}
        exported, opt = self.snapshot()
        return {"network": exported, "optimizer": opt, "backend": {**self.hip.info, "trainingAvailable": True, "mode": "GPU training / CPU inference"}}

    def snapshot(self):
        network, optimizer = dict(self.outer), {}
        for name, layer in self.layers.items():
            i, h, n = layer["inputs"], layer["hidden"], layer["length"]
            network[name] = {"inputSize": i, "hiddenSize": h, **split(self.hip.read(layer["weights"], n), i, h)}
            optimizer[name] = {"t": layer["step"], **split(self.hip.read(layer["m"], n), i, h, "m"),
                **split(self.hip.read(layer["v"], n), i, h, "v"), **split([0.0] * n, i, h, "g")}
        return network, optimizer

    def train(self, records, learning_rate, entropy, debug=False):
        if not records or not (0 < learning_rate <= 1 and 0 <= entropy <= 1):
            raise ValueError("Invalid batch or learning configuration")
        before = set(self.hip.buffers)
        started = time.perf_counter()
        try:
            offsets, selected, reward, actions, states = [0], [], [], [], []
            for record in records:
                if len(record["state"]) != self.layers["value"]["inputs"] or not record["actions"]:
                    raise ValueError("Invalid state/action features")
                if not 0 <= record["selected"] < len(record["actions"]):
                    raise ValueError("Selected action is outside legal mask")
                for a in record["actions"]:
                    if len(a) != self.layers["policy"]["inputs"]: raise ValueError("Invalid action dimensions")
                    actions.extend(a)
                states.extend(record["state"])
                offsets.append(offsets[-1] + len(record["actions"]))
                selected.append(record["selected"]); reward.append(record["reward"])
            count, action_count = len(records), offsets[-1]
            buffers = {}
            for name, values, n in (("policy", actions, action_count), ("value", states, count)):
                layer = self.layers[name]
                b = {"x": self.hip.upload(values), "h": self.hip.alloc(n * layer["hidden"] * 4),
                     "y": self.hip.alloc(n * 4), "delta": self.hip.alloc(n * 4),
                     "grad": self.hip.alloc(layer["length"] * 4), "scale": self.hip.alloc(4), "n": n}
                buffers[name] = b
                self.launch("mlp_forward", [b["x"], layer["weights"], b["h"], b["y"], n, layer["inputs"], layer["hidden"]], n)
            p, v = buffers["policy"], buffers["value"]
            loss_buffer = self.hip.alloc(count * 3 * 4)
            self.launch("policy_delta", [p["y"], v["y"], self.hip.upload(offsets, ctype=C.c_int),
                self.hip.upload(selected, ctype=C.c_int), self.hip.upload(reward), p["delta"], v["delta"],
                loss_buffer, count, float(entropy)], count)
            for name in ("policy", "value"):
                layer, b = self.layers[name], buffers[name]
                self.launch("mlp_gradient", [layer["weights"], b["x"], b["h"], b["delta"], b["grad"],
                    b["n"], layer["inputs"], layer["hidden"], 1 if name == "policy" else 0], layer["length"])
                self.launch("gradient_scale", [b["grad"], b["scale"], layer["length"], count])
                layer["step"] += 1
                self.launch("adam_update", [layer["weights"], layer["m"], layer["v"], b["grad"], b["scale"],
                    layer["length"], layer["step"], float(learning_rate)], layer["length"])
            self.hip.synchronize()
            network, optimizer = self.snapshot()
            raw_loss = self.hip.read(loss_buffer, count * 3)
            losses = {key: sum(raw_loss[index::3]) / count for index, key in enumerate(("policy", "value", "entropy"))}
            if not all(math.isfinite(x) for x in raw_loss): raise RuntimeError("Nonfinite GPU loss")
            response = {"network": network, "optimizer": optimizer, "loss": losses,
                "gpuBatchSeconds": time.perf_counter() - started, "records": count, "legalActionSamples": action_count,
                "backend": {**self.hip.info, "trainingVerified": True, "mode": "GPU training / CPU inference"}}
            if debug:
                for name in ("policy", "value"):
                    layer, b = self.layers[name], buffers[name]
                    self.launch("mlp_forward", [b["x"], layer["weights"], b["h"], b["y"], b["n"], layer["inputs"], layer["hidden"]], b["n"])
                self.hip.synchronize()
                response["predictions"] = {"policy": self.hip.read(p["y"], action_count), "value": self.hip.read(v["y"], count)}
            return response
        finally:
            for pointer, _ in list(self.hip.buffers.values()):
                if pointer.value not in before: self.hip.free(pointer)


def main():
    trainer = None
    signal.signal(signal.SIGINT, signal.SIG_IGN)  # Bun handles safe-boundary checkpointing.
    for line in sys.stdin:
        message = {}
        try:
            message = json.loads(line)
            op = message["op"]
            if op == "close":
                print(json.dumps({"id": message["id"], "closed": True}), flush=True)
                break
            if op == "init":
                if trainer: raise ValueError("Worker already initialized")
                trainer = GPUTrainer()
                reply = trainer.init(message["network"], message["optimizer"])
            elif op == "train" and trainer:
                reply = trainer.train(message["records"], message["learningRate"], message["entropy"], message.get("debug", False))
            else: raise ValueError("Initialize the GPU before training")
            reply["id"] = message["id"]
        except Exception as error:
            reply = {"id": message.get("id"), "error": f"{type(error).__name__}: {error}"}
        print(json.dumps(reply, allow_nan=False), flush=True)
    if trainer: trainer.hip.close()


if __name__ == "__main__": main()
