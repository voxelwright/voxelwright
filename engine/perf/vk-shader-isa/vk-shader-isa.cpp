// Native Vulkan shader ISA / register / spill / occupancy inspector via
// VK_KHR_pipeline_executable_properties (#2862).
//
// Auto-built into `~/.cache/vw-perf/vk-shader-isa/` by build.mjs (uses system
// <vulkan/vulkan.h> when present, falling back to vk_minimal.h when only libvulkan.so
// is installed).
//
// Notes:
//   - NVIDIA 620.x packs per-thread local memory bytes in the low 32 bits of
//     "Local Memory Size" (including indexed private arrays and spills); raw driver
//     statistics are preserved verbatim alongside normalized `localMemoryBytes`.
//   - Intel Mesa ANV reports "Spills" as a spill-op count (`spillCount`) and
//     "Scratch Memory Size" as `localMemoryBytes`, plus exact "Instructions" (`"driver"`).
//   - NVIDIA reports "Binary Size" (bytes) without an instruction count; Ampere/Ada SASS
//     instructions are 16-byte fixed words, so `instructionCount` is derived as
//     `binarySize / 16` with `instructionCountSource: "binarySize/16"`.
//
// Usage:
//   vk-shader-isa --spv <path> [--stage compute|fragment|vertex] [--entry <name>]
//                 [--device <substr|index>] [--layout <layout.json>]
//                 [--dump-ir] [--reflect-only] [--list-devices]
//
// Outputs deterministic JSON to stdout. Errors go to stderr with a non-zero exit code.

#if defined(__has_include)
#if __has_include(<vulkan/vulkan.h>)
#include <vulkan/vulkan.h>
#else
#include "vk_minimal.h"
#endif
#else
#include <vulkan/vulkan.h>
#endif

#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <map>
#include <optional>
#include <set>
#include <sstream>
#include <string>
#include <vector>

namespace {

// ── Minimal JSON escaping ────────────────────────────────────────────────────

std::string jsonEscape(const std::string& s) {
  std::ostringstream o;
  o << '"';
  for (unsigned char c : s) {
    switch (c) {
      case '"':  o << "\\\""; break;
      case '\\': o << "\\\\"; break;
      case '\b': o << "\\b";  break;
      case '\f': o << "\\f";  break;
      case '\n': o << "\\n";  break;
      case '\r': o << "\\r";  break;
      case '\t': o << "\\t";  break;
      default:
        if (c < 0x20) {
          o << "\\u" << std::hex << std::setw(4) << std::setfill('0') << int(c) << std::dec;
        } else {
          o << char(c);
        }
    }
  }
  o << '"';
  return o.str();
}

std::string toLower(std::string s) {
  std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) { return char(std::tolower(c)); });
  return s;
}

std::string vkResultName(VkResult r) {
  switch (r) {
    case VK_SUCCESS: return "VK_SUCCESS";
    case VK_ERROR_OUT_OF_HOST_MEMORY: return "VK_ERROR_OUT_OF_HOST_MEMORY";
    case VK_ERROR_OUT_OF_DEVICE_MEMORY: return "VK_ERROR_OUT_OF_DEVICE_MEMORY";
    case VK_ERROR_INITIALIZATION_FAILED: return "VK_ERROR_INITIALIZATION_FAILED";
    case VK_ERROR_DEVICE_LOST: return "VK_ERROR_DEVICE_LOST";
    case VK_ERROR_EXTENSION_NOT_PRESENT: return "VK_ERROR_EXTENSION_NOT_PRESENT";
    case VK_ERROR_FEATURE_NOT_PRESENT: return "VK_ERROR_FEATURE_NOT_PRESENT";
    case VK_ERROR_INCOMPATIBLE_DRIVER: return "VK_ERROR_INCOMPATIBLE_DRIVER";
    case VK_ERROR_INVALID_SHADER_NV: return "VK_ERROR_INVALID_SHADER_NV";
    default: return "VkResult(" + std::to_string(int(r)) + ")";
  }
}

// ── Minimal SPIR-V constants & reflection ────────────────────────────────────

constexpr uint32_t SPV_MAGIC = 0x07230203u;

constexpr uint16_t OP_ENTRY_POINT        = 15;
constexpr uint16_t OP_TYPE_VOID          = 19;
constexpr uint16_t OP_TYPE_BOOL          = 20;
constexpr uint16_t OP_TYPE_INT           = 21;
constexpr uint16_t OP_TYPE_FLOAT         = 22;
constexpr uint16_t OP_TYPE_VECTOR        = 23;
constexpr uint16_t OP_TYPE_MATRIX        = 24;
constexpr uint16_t OP_TYPE_IMAGE         = 25;
constexpr uint16_t OP_TYPE_SAMPLER       = 26;
constexpr uint16_t OP_TYPE_SAMPLED_IMAGE = 27;
constexpr uint16_t OP_TYPE_ARRAY         = 28;
constexpr uint16_t OP_TYPE_RUNTIME_ARRAY = 29;
constexpr uint16_t OP_TYPE_STRUCT        = 30;
constexpr uint16_t OP_TYPE_POINTER       = 32;
constexpr uint16_t OP_CONSTANT           = 43;
constexpr uint16_t OP_VARIABLE           = 59;
constexpr uint16_t OP_DECORATE           = 71;

constexpr uint32_t EXEC_MODEL_VERTEX     = 0;
constexpr uint32_t EXEC_MODEL_FRAGMENT   = 4;
constexpr uint32_t EXEC_MODEL_GLCOMPUTE  = 5;

constexpr uint32_t SC_UNIFORM_CONSTANT   = 0;
constexpr uint32_t SC_INPUT              = 1;
constexpr uint32_t SC_UNIFORM            = 2;
constexpr uint32_t SC_OUTPUT             = 3;
constexpr uint32_t SC_PUSH_CONSTANT      = 9;
constexpr uint32_t SC_STORAGE_BUFFER     = 12;

constexpr uint32_t DEC_BLOCK             = 2;
constexpr uint32_t DEC_BUFFER_BLOCK      = 3;
constexpr uint32_t DEC_BUILTIN           = 11;
constexpr uint32_t DEC_LOCATION          = 30;
constexpr uint32_t DEC_BINDING           = 33;
constexpr uint32_t DEC_DESCRIPTOR_SET    = 34;

constexpr uint32_t BUILTIN_FRAG_DEPTH    = 22;

struct SpvEntryPoint {
  uint32_t execModel = 0;
  uint32_t id = 0;
  std::string name;
  std::set<uint32_t> interfaces;
};

struct SpvType {
  uint16_t opcode = 0;
  uint32_t width = 32;
  uint32_t signedness = 0;
  uint32_t elemType = 0;
  uint32_t count = 1;
  uint32_t countId = 0;
  uint32_t storageClass = 0;
  uint32_t imageDim = 0;
  uint32_t imageSampled = 0;
  std::vector<uint32_t> members;
};

struct ReflectedBinding {
  uint32_t set = 0;
  uint32_t binding = 0;
  VkDescriptorType type = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER;
  uint32_t count = 1;
};

enum class IoScalarKind { Float, Uint, Sint };

struct ReflectedIo {
  uint32_t location = 0;
  IoScalarKind kind = IoScalarKind::Float;
  uint32_t components = 4;
  uint32_t width = 32;
};

struct ReflectedModule {
  std::vector<SpvEntryPoint> entryPoints;
  std::vector<ReflectedBinding> bindings;
  bool hasPushConstants = false;
  std::map<uint32_t, ReflectedIo> inputs;
  std::map<uint32_t, ReflectedIo> outputs;
  bool writesFragDepth = false;
};

std::string readSpvString(const std::vector<uint32_t>& words, size_t start, size_t end, size_t* nextWord) {
  std::string out;
  for (size_t i = start; i < end; ++i) {
    uint32_t w = words[i];
    for (int b = 0; b < 4; ++b) {
      char c = char((w >> (b * 8)) & 0xFFu);
      if (c == '\0') {
        if (nextWord) *nextWord = i + 1;
        return out;
      }
      out.push_back(c);
    }
  }
  if (nextWord) *nextWord = end;
  return out;
}

std::string execModelToStage(uint32_t m) {
  switch (m) {
    case EXEC_MODEL_VERTEX: return "vertex";
    case EXEC_MODEL_FRAGMENT: return "fragment";
    case EXEC_MODEL_GLCOMPUTE: return "compute";
    default: return "unknown";
  }
}

bool reflectSpirv(const std::vector<uint32_t>& words, const std::string& wantedStage,
                  const std::string& wantedEntry, ReflectedModule& out,
                  SpvEntryPoint& selectedEp, std::string& err) {
  if (words.size() < 5 || words[0] != SPV_MAGIC) {
    err = "Input is not a valid SPIR-V binary (missing magic 0x07230203).";
    return false;
  }

  std::map<uint32_t, SpvType> types;
  std::map<uint32_t, uint64_t> constants;
  std::map<uint32_t, uint32_t> decSet;
  std::map<uint32_t, uint32_t> decBinding;
  std::map<uint32_t, uint32_t> decLocation;
  std::map<uint32_t, uint32_t> decBuiltIn;
  std::set<uint32_t> bufferBlockTypes;
  struct VarInfo { uint32_t ptrType; uint32_t id; uint32_t storageClass; };
  std::vector<VarInfo> vars;

  size_t i = 5;
  while (i < words.size()) {
    uint32_t w0 = words[i];
    uint16_t wc = uint16_t(w0 >> 16);
    uint16_t op = uint16_t(w0 & 0xFFFFu);
    if (wc == 0 || i + wc > words.size()) {
      err = "Malformed SPIR-V instruction stream at word " + std::to_string(i);
      return false;
    }

    if (op == OP_ENTRY_POINT && wc >= 4) {
      SpvEntryPoint ep;
      ep.execModel = words[i + 1];
      ep.id = words[i + 2];
      size_t afterName = i + 3;
      ep.name = readSpvString(words, i + 3, i + wc, &afterName);
      for (size_t k = afterName; k < i + wc; ++k) ep.interfaces.insert(words[k]);
      out.entryPoints.push_back(std::move(ep));
    } else if (op == OP_DECORATE && wc >= 3) {
      uint32_t target = words[i + 1];
      uint32_t dec = words[i + 2];
      if (dec == DEC_DESCRIPTOR_SET && wc >= 4) decSet[target] = words[i + 3];
      else if (dec == DEC_BINDING && wc >= 4) decBinding[target] = words[i + 3];
      else if (dec == DEC_LOCATION && wc >= 4) decLocation[target] = words[i + 3];
      else if (dec == DEC_BUILTIN && wc >= 4) decBuiltIn[target] = words[i + 3];
      else if (dec == DEC_BUFFER_BLOCK) bufferBlockTypes.insert(target);
    } else if (op == OP_TYPE_VOID && wc >= 2) {
      types[words[i + 1]] = SpvType{op};
    } else if (op == OP_TYPE_BOOL && wc >= 2) {
      types[words[i + 1]] = SpvType{op};
    } else if (op == OP_TYPE_INT && wc >= 4) {
      SpvType t; t.opcode = op; t.width = words[i + 2]; t.signedness = words[i + 3];
      types[words[i + 1]] = t;
    } else if (op == OP_TYPE_FLOAT && wc >= 3) {
      SpvType t; t.opcode = op; t.width = words[i + 2];
      types[words[i + 1]] = t;
    } else if (op == OP_TYPE_VECTOR && wc >= 4) {
      SpvType t; t.opcode = op; t.elemType = words[i + 2]; t.count = words[i + 3];
      types[words[i + 1]] = t;
    } else if (op == OP_TYPE_MATRIX && wc >= 4) {
      SpvType t; t.opcode = op; t.elemType = words[i + 2]; t.count = words[i + 3];
      types[words[i + 1]] = t;
    } else if (op == OP_TYPE_IMAGE && wc >= 9) {
      SpvType t; t.opcode = op; t.elemType = words[i + 2]; t.imageDim = words[i + 3]; t.imageSampled = words[i + 7];
      types[words[i + 1]] = t;
    } else if (op == OP_TYPE_SAMPLER && wc >= 2) {
      types[words[i + 1]] = SpvType{op};
    } else if (op == OP_TYPE_SAMPLED_IMAGE && wc >= 3) {
      SpvType t; t.opcode = op; t.elemType = words[i + 2];
      types[words[i + 1]] = t;
    } else if (op == OP_TYPE_ARRAY && wc >= 4) {
      SpvType t; t.opcode = op; t.elemType = words[i + 2]; t.countId = words[i + 3];
      types[words[i + 1]] = t;
    } else if (op == OP_TYPE_RUNTIME_ARRAY && wc >= 3) {
      SpvType t; t.opcode = op; t.elemType = words[i + 2];
      types[words[i + 1]] = t;
    } else if (op == OP_TYPE_STRUCT && wc >= 2) {
      SpvType t; t.opcode = op;
      for (size_t k = i + 2; k < i + wc; ++k) t.members.push_back(words[k]);
      types[words[i + 1]] = std::move(t);
    } else if (op == OP_TYPE_POINTER && wc >= 4) {
      SpvType t; t.opcode = op; t.storageClass = words[i + 2]; t.elemType = words[i + 3];
      types[words[i + 1]] = t;
    } else if (op == OP_CONSTANT && wc >= 4) {
      uint64_t val = words[i + 3];
      if (wc >= 5) val |= (uint64_t(words[i + 4]) << 32);
      constants[words[i + 2]] = val;
    } else if (op == OP_VARIABLE && wc >= 4) {
      vars.push_back(VarInfo{words[i + 1], words[i + 2], words[i + 3]});
    }

    i += wc;
  }

  if (out.entryPoints.empty()) {
    err = "SPIR-V module contains no OpEntryPoint.";
    return false;
  }

  // Pick entry point.
  bool found = false;
  for (const auto& ep : out.entryPoints) {
    std::string st = execModelToStage(ep.execModel);
    bool stageOk = wantedStage.empty() || st == wantedStage;
    bool nameOk = wantedEntry.empty() || ep.name == wantedEntry;
    if (stageOk && nameOk) {
      selectedEp = ep;
      found = true;
      break;
    }
  }
  if (!found) {
    std::ostringstream o;
    o << "No matching entry point for stage='" << (wantedStage.empty() ? "*" : wantedStage)
      << "' entry='" << (wantedEntry.empty() ? "*" : wantedEntry) << "'. Available: ";
    for (size_t k = 0; k < out.entryPoints.size(); ++k) {
      if (k) o << ", ";
      o << out.entryPoints[k].name << "(" << execModelToStage(out.entryPoints[k].execModel) << ")";
    }
    err = o.str();
    return false;
  }

  auto describeIoType = [&](uint32_t typeId) -> ReflectedIo {
    ReflectedIo io;
    auto it = types.find(typeId);
    if (it == types.end()) return io;
    const SpvType* t = &it->second;
    if (t->opcode == OP_TYPE_VECTOR) {
      io.components = std::clamp(t->count, 1u, 4u);
      auto et = types.find(t->elemType);
      if (et != types.end()) t = &et->second;
    } else {
      io.components = 1;
    }
    if (t->opcode == OP_TYPE_INT) {
      io.kind = t->signedness ? IoScalarKind::Sint : IoScalarKind::Uint;
      io.width = t->width;
    } else if (t->opcode == OP_TYPE_FLOAT) {
      io.kind = IoScalarKind::Float;
      io.width = t->width;
    }
    return io;
  };

  std::map<std::pair<uint32_t, uint32_t>, ReflectedBinding> bindingMap;

  for (const auto& v : vars) {
    auto ptIt = types.find(v.ptrType);
    if (ptIt == types.end() || ptIt->second.opcode != OP_TYPE_POINTER) continue;
    uint32_t pointeeId = ptIt->second.elemType;

    if (v.storageClass == SC_PUSH_CONSTANT) {
      out.hasPushConstants = true;
      continue;
    }

    if (v.storageClass == SC_INPUT || v.storageClass == SC_OUTPUT) {
      if (!selectedEp.interfaces.empty() && !selectedEp.interfaces.count(v.id)) continue;
      auto bi = decBuiltIn.find(v.id);
      if (bi != decBuiltIn.end()) {
        if (v.storageClass == SC_OUTPUT && bi->second == BUILTIN_FRAG_DEPTH) {
          out.writesFragDepth = true;
        }
        continue;
      }
      auto locIt = decLocation.find(v.id);
      if (locIt == decLocation.end()) continue;
      uint32_t baseLoc = locIt->second;

      auto tIt = types.find(pointeeId);
      if (tIt != types.end() && tIt->second.opcode == OP_TYPE_MATRIX) {
        ReflectedIo col = describeIoType(tIt->second.elemType);
        for (uint32_t c = 0; c < tIt->second.count; ++c) {
          col.location = baseLoc + c;
          if (v.storageClass == SC_INPUT) out.inputs[col.location] = col;
          else out.outputs[col.location] = col;
        }
      } else if (tIt != types.end() && tIt->second.opcode == OP_TYPE_ARRAY) {
        uint32_t len = constants.count(tIt->second.countId) ? uint32_t(constants[tIt->second.countId]) : 1u;
        ReflectedIo elem = describeIoType(tIt->second.elemType);
        for (uint32_t k = 0; k < std::min(len, 16u); ++k) {
          elem.location = baseLoc + k;
          if (v.storageClass == SC_INPUT) out.inputs[elem.location] = elem;
          else out.outputs[elem.location] = elem;
        }
      } else {
        ReflectedIo io = describeIoType(pointeeId);
        io.location = baseLoc;
        if (v.storageClass == SC_INPUT) out.inputs[io.location] = io;
        else out.outputs[io.location] = io;
      }
      continue;
    }

    if (v.storageClass != SC_UNIFORM_CONSTANT &&
        v.storageClass != SC_UNIFORM &&
        v.storageClass != SC_STORAGE_BUFFER) {
      continue;
    }
    if (!decBinding.count(v.id)) continue;

    uint32_t set = decSet.count(v.id) ? decSet[v.id] : 0u;
    uint32_t binding = decBinding[v.id];
    uint32_t count = 1;
    uint32_t unwrapped = pointeeId;
    auto ut = types.find(unwrapped);
    if (ut != types.end() && (ut->second.opcode == OP_TYPE_ARRAY || ut->second.opcode == OP_TYPE_RUNTIME_ARRAY)) {
      if (ut->second.opcode == OP_TYPE_ARRAY && constants.count(ut->second.countId)) {
        count = std::max(1u, uint32_t(constants[ut->second.countId]));
      }
      unwrapped = ut->second.elemType;
      ut = types.find(unwrapped);
    }

    VkDescriptorType dtype = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER;
    if (v.storageClass == SC_STORAGE_BUFFER) {
      dtype = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER;
    } else if (v.storageClass == SC_UNIFORM) {
      dtype = bufferBlockTypes.count(unwrapped)
          ? VK_DESCRIPTOR_TYPE_STORAGE_BUFFER
          : VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER;
    } else if (v.storageClass == SC_UNIFORM_CONSTANT && ut != types.end()) {
      const SpvType& t = ut->second;
      if (t.opcode == OP_TYPE_SAMPLER) {
        dtype = VK_DESCRIPTOR_TYPE_SAMPLER;
      } else if (t.opcode == OP_TYPE_SAMPLED_IMAGE) {
        dtype = VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
      } else if (t.opcode == OP_TYPE_IMAGE) {
        if (t.imageDim == 5) { // Buffer
          dtype = (t.imageSampled == 2)
              ? VK_DESCRIPTOR_TYPE_STORAGE_TEXEL_BUFFER
              : VK_DESCRIPTOR_TYPE_UNIFORM_TEXEL_BUFFER;
        } else {
          dtype = (t.imageSampled == 2)
              ? VK_DESCRIPTOR_TYPE_STORAGE_IMAGE
              : VK_DESCRIPTOR_TYPE_SAMPLED_IMAGE;
        }
      }
    }

    bindingMap[{set, binding}] = ReflectedBinding{set, binding, dtype, count};
  }

  for (const auto& kv : bindingMap) out.bindings.push_back(kv.second);
  return true;
}

// ── Synthetic passthrough SPIR-V vertex shader matching fragment inputs ──────
// Emits a minimal valid SPIR-V 1.0 vertex shader that outputs gl_Position and
// every location/type consumed by the target fragment shader so the driver
// builds a valid graphics pipeline with exact interface matching.

std::vector<uint32_t> buildDummyVertexSpirv(const std::map<uint32_t, ReflectedIo>& fragInputs) {
  std::vector<uint32_t> caps, eps, decs, types, body;
  uint32_t nextId = 1;
  auto alloc = [&]() { return nextId++; };
  auto emit = [](std::vector<uint32_t>& v, uint16_t op, std::initializer_list<uint32_t> args) {
    v.push_back((uint32_t(args.size() + 1) << 16) | op);
    for (uint32_t a : args) v.push_back(a);
  };

  // OpCapability Shader (17, 1)
  emit(caps, 17, {1});
  // OpMemoryModel Logical GLSL450 (14, 0, 1)
  emit(caps, 14, {0, 1});

  uint32_t idVoid = alloc();
  uint32_t idFnType = alloc();
  uint32_t idF32 = alloc();
  uint32_t idVec4F = alloc();
  uint32_t idPtrOutVec4F = alloc();
  uint32_t idPosVar = alloc();
  uint32_t idZeroF = alloc();
  uint32_t idOneF = alloc();
  uint32_t idPosConst = alloc();
  uint32_t idMain = alloc();
  uint32_t idEntryLabel = alloc();

  emit(types, OP_TYPE_VOID, {idVoid});
  emit(types, 33 /* OpTypeFunction */, {idFnType, idVoid});
  emit(types, OP_TYPE_FLOAT, {idF32, 32});
  emit(types, OP_TYPE_VECTOR, {idVec4F, idF32, 4});
  emit(types, OP_TYPE_POINTER, {idPtrOutVec4F, SC_OUTPUT, idVec4F});
  emit(types, OP_VARIABLE, {idPtrOutVec4F, idPosVar, SC_OUTPUT});
  emit(decs, OP_DECORATE, {idPosVar, DEC_BUILTIN, 0 /* Position */});

  uint32_t oneBits = 0x3f800000u;
  emit(types, OP_CONSTANT, {idF32, idZeroF, 0u});
  emit(types, OP_CONSTANT, {idF32, idOneF, oneBits});
  emit(types, 44 /* OpConstantComposite */, {idVec4F, idPosConst, idZeroF, idZeroF, idZeroF, idOneF});

  // Also declare VertexIndex built-in so outputs are non-constant (prevents driver from folding away
  // downstream fragment shader logic when inputs look trivially constant).
  uint32_t idI32 = alloc();
  uint32_t idU32 = alloc();
  uint32_t idPtrInI32 = alloc();
  uint32_t idVertIdxVar = alloc();
  emit(types, OP_TYPE_INT, {idI32, 32, 1});
  emit(types, OP_TYPE_INT, {idU32, 32, 0});
  emit(types, OP_TYPE_POINTER, {idPtrInI32, SC_INPUT, idI32});
  emit(types, OP_VARIABLE, {idPtrInI32, idVertIdxVar, SC_INPUT});
  emit(decs, OP_DECORATE, {idVertIdxVar, DEC_BUILTIN, 42 /* VertexIndex */});

  // Helper type caches
  std::map<std::pair<int, uint32_t>, uint32_t> typeCache;
  typeCache[{0, 1}] = idF32;
  typeCache[{0, 4}] = idVec4F;
  typeCache[{1, 1}] = idU32;
  typeCache[{2, 1}] = idI32;

  auto getIoType = [&](IoScalarKind k, uint32_t comps) -> uint32_t {
    int ki = (k == IoScalarKind::Float) ? 0 : (k == IoScalarKind::Uint ? 1 : 2);
    auto key = std::make_pair(ki, comps);
    auto it = typeCache.find(key);
    if (it != typeCache.end()) return it->second;
    uint32_t scalarId = typeCache[{ki, 1}];
    uint32_t vecId = alloc();
    emit(types, OP_TYPE_VECTOR, {vecId, scalarId, comps});
    typeCache[key] = vecId;
    return vecId;
  };

  // Function body
  emit(body, 54 /* OpFunction */, {idVoid, idMain, 0, idFnType});
  emit(body, 248 /* OpLabel */, {idEntryLabel});
  emit(body, 62 /* OpStore */, {idPosVar, idPosConst});

  uint32_t idLoadIdx = alloc();
  uint32_t idIdxF = alloc();
  uint32_t idIdxU = alloc();
  if (!fragInputs.empty()) {
    emit(body, 61 /* OpLoad */, {idI32, idLoadIdx, idVertIdxVar});
    emit(body, 111 /* OpConvertSToF */, {idF32, idIdxF, idLoadIdx});
    emit(body, 124 /* OpBitcast */, {idU32, idIdxU, idLoadIdx});
  }

  std::vector<uint32_t> interfaces = {idPosVar, idVertIdxVar};

  for (const auto& kv : fragInputs) {
    const auto& io = kv.second;
    uint32_t tId = getIoType(io.kind, io.components);
    uint32_t ptrId = alloc();
    uint32_t varId = alloc();
    emit(types, OP_TYPE_POINTER, {ptrId, SC_OUTPUT, tId});
    emit(types, OP_VARIABLE, {ptrId, varId, SC_OUTPUT});
    emit(decs, OP_DECORATE, {varId, DEC_LOCATION, io.location});
    interfaces.push_back(varId);

    uint32_t scalarVal = (io.kind == IoScalarKind::Float) ? idIdxF
                       : (io.kind == IoScalarKind::Uint ? idIdxU : idLoadIdx);
    uint32_t storeVal = scalarVal;
    if (io.components > 1) {
      storeVal = alloc();
      std::vector<uint32_t> args = {tId, storeVal};
      for (uint32_t c = 0; c < io.components; ++c) args.push_back(scalarVal);
      body.push_back((uint32_t(args.size() + 1) << 16) | 80 /* OpCompositeConstruct */);
      for (uint32_t a : args) body.push_back(a);
    }
    emit(body, 62 /* OpStore */, {varId, storeVal});
  }

  emit(body, 253 /* OpReturn */, {});
  emit(body, 56 /* OpFunctionEnd */, {});

  // OpEntryPoint Vertex %main "main" interfaces...
  // "main\0" = 2 words: 'm','a','i','n' and '\0','\0','\0','\0'
  std::vector<uint32_t> epInst;
  epInst.push_back(0); // placeholder
  epInst.push_back(EXEC_MODEL_VERTEX);
  epInst.push_back(idMain);
  epInst.push_back(uint32_t('m') | (uint32_t('a') << 8) | (uint32_t('i') << 16) | (uint32_t('n') << 24));
  epInst.push_back(0u);
  for (uint32_t id : interfaces) epInst.push_back(id);
  epInst[0] = (uint32_t(epInst.size()) << 16) | OP_ENTRY_POINT;
  eps.insert(eps.end(), epInst.begin(), epInst.end());

  std::vector<uint32_t> out;
  out.push_back(SPV_MAGIC);
  out.push_back(0x00010000u); // SPIR-V 1.0
  out.push_back(0u);
  out.push_back(nextId);
  out.push_back(0u);
  out.insert(out.end(), caps.begin(), caps.end());
  out.insert(out.end(), eps.begin(), eps.end());
  out.insert(out.end(), decs.begin(), decs.end());
  out.insert(out.end(), types.begin(), types.end());
  out.insert(out.end(), body.begin(), body.end());
  return out;
}

VkFormat formatForIo(const ReflectedIo& io) {
  if (io.kind == IoScalarKind::Uint) {
    switch (io.components) {
      case 1: return VK_FORMAT_R32_UINT;
      case 2: return VK_FORMAT_R32G32_UINT;
      case 3: return VK_FORMAT_R32G32B32_UINT;
      default: return VK_FORMAT_R32G32B32A32_UINT;
    }
  }
  if (io.kind == IoScalarKind::Sint) {
    switch (io.components) {
      case 1: return VK_FORMAT_R32_SINT;
      case 2: return VK_FORMAT_R32G32_SINT;
      case 3: return VK_FORMAT_R32G32B32_SINT;
      default: return VK_FORMAT_R32G32B32A32_SINT;
    }
  }
  switch (io.components) {
    case 1: return VK_FORMAT_R32_SFLOAT;
    case 2: return VK_FORMAT_R32G32_SFLOAT;
    case 3: return VK_FORMAT_R32G32B32_SFLOAT;
    default: return VK_FORMAT_R32G32B32A32_SFLOAT;
  }
}

// ── Optional JSON pipeline layout parser (minimal) ───────────────────────────
// Accepts [{"set":0,"binding":0,"type":"storageBuffer","count":1}, ...] or
// {"bindings":[...],"pushConstants":true}

VkDescriptorType parseDescriptorType(const std::string& raw) {
  std::string t = toLower(raw);
  if (t == "uniform" || t == "uniformbuffer" || t == "uniform_buffer") return VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER;
  if (t == "storage" || t == "storagebuffer" || t == "storage_buffer") return VK_DESCRIPTOR_TYPE_STORAGE_BUFFER;
  if (t == "sampler") return VK_DESCRIPTOR_TYPE_SAMPLER;
  if (t == "sampledimage" || t == "sampled_image" || t == "texture") return VK_DESCRIPTOR_TYPE_SAMPLED_IMAGE;
  if (t == "storageimage" || t == "storage_image" || t == "storagetexture") return VK_DESCRIPTOR_TYPE_STORAGE_IMAGE;
  if (t == "combinedimagesampler" || t == "combined_image_sampler") return VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER;
  return VK_DESCRIPTOR_TYPE_STORAGE_BUFFER;
}

bool loadLayoutJson(const std::string& path, std::vector<ReflectedBinding>& outBindings, bool& hasPush, std::string& err) {
  std::ifstream f(path);
  if (!f) { err = "Cannot open layout JSON file: " + path; return false; }
  std::string text((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
  if (text.find("\"pushConstants\":true") != std::string::npos ||
      text.find("\"pushConstants\": true") != std::string::npos) {
    hasPush = true;
  }
  size_t pos = 0;
  while ((pos = text.find('{', pos)) != std::string::npos) {
    size_t end = text.find('}', pos);
    if (end == std::string::npos) break;
    std::string obj = text.substr(pos, end - pos + 1);
    pos = end + 1;
    auto findUint = [&](const char* key, uint32_t def) -> std::optional<uint32_t> {
      std::string needle = std::string("\"") + key + "\"";
      size_t k = obj.find(needle);
      if (k == std::string::npos) return std::nullopt;
      size_t c = obj.find(':', k + needle.size());
      if (c == std::string::npos) return std::nullopt;
      const char* p = obj.c_str() + c + 1;
      while (*p == ' ' || *p == '\t' || *p == '\n') ++p;
      if (*p < '0' || *p > '9') return def;
      return uint32_t(std::strtoul(p, nullptr, 10));
    };
    auto findStr = [&](const char* key) -> std::string {
      std::string needle = std::string("\"") + key + "\"";
      size_t k = obj.find(needle);
      if (k == std::string::npos) return "";
      size_t c = obj.find(':', k + needle.size());
      if (c == std::string::npos) return "";
      size_t q1 = obj.find('"', c + 1);
      if (q1 == std::string::npos) return "";
      size_t q2 = obj.find('"', q1 + 1);
      if (q2 == std::string::npos) return "";
      return obj.substr(q1 + 1, q2 - q1 - 1);
    };
    auto bOpt = findUint("binding", 0);
    std::string tStr = findStr("type");
    if (!bOpt.has_value() || tStr.empty()) continue;
    ReflectedBinding rb;
    rb.set = findUint("set", 0).value_or(0);
    rb.binding = *bOpt;
    rb.type = parseDescriptorType(tStr);
    rb.count = std::max(1u, findUint("count", 1).value_or(1));
    outBindings.push_back(rb);
  }
  return true;
}

// ── Statistic normalization ──────────────────────────────────────────────────

struct NormalizedStats {
  std::optional<double> registers;
  std::optional<double> maxLiveRegisters;
  std::optional<double> localMemoryBytes;
  std::optional<double> spillCount;
  std::optional<double> spillBytes;
  std::optional<double> instructionCount;
  std::string instructionCountSource;
  std::optional<double> binarySizeBytes;
  std::optional<double> occupancyPct;
  std::optional<double> sharedMemoryBytes;
  std::optional<double> stackBytes;
};

void normalizeStat(const std::string& rawName, double val, uint64_t rawU64, bool isU64,
                   uint32_t vendorId, NormalizedStats& n) {
  std::string k = toLower(rawName);
  if (k == "max live registers") {
    n.maxLiveRegisters = val;
  } else if ((k.find("register") != std::string::npos && k.find("spill") == std::string::npos &&
              k.find("uniform") == std::string::npos && k.find("push constant") == std::string::npos) ||
             k == "vgprs" || k == "registers" || k == "register count") {
    if (!n.registers.has_value() || k.find("count") != std::string::npos || k == "registers") {
      n.registers = val;
    }
  }
  if (k.find("local memory") != std::string::npos || k.find("scratch") != std::string::npos) {
    // NVIDIA proprietary drivers pack per-thread local memory bytes in the low 32 bits of
    // "Local Memory Size" while placing driver metadata (e.g. 0x10) in the high 32 bits.
    double bytes = val;
    if (vendorId == 0x10de && isU64 && (rawU64 >> 32) != 0) {
      bytes = double(rawU64 & 0xffffffffULL);
    }
    n.localMemoryBytes = bytes;
  }
  if (k == "spills" || (k.find("spill") != std::string::npos && k.find("byte") == std::string::npos &&
                        k.find("load") == std::string::npos && k.find("store") == std::string::npos)) {
    // Intel Mesa ANV reports "Spills" as a count of spill operations, not bytes.
    n.spillCount = val;
  } else if (k.find("spill") != std::string::npos && k.find("byte") != std::string::npos) {
    n.spillBytes = val;
  }
  if (k.find("stack") != std::string::npos) {
    n.stackBytes = val;
  }
  if (k == "binary size" || k == "code size") {
    n.binarySizeBytes = val;
  }
  if (k.find("instruction") != std::string::npos) {
    n.instructionCount = val;
    n.instructionCountSource = "driver";
  }
  if (k.find("occupancy") != std::string::npos) {
    n.occupancyPct = val;
  }
  if (k.find("shared memory") != std::string::npos || k.find("workgroup memory") != std::string::npos ||
      k.find("lds") != std::string::npos) {
    n.sharedMemoryBytes = val;
  }
}

std::string descriptorTypeName(VkDescriptorType t) {
  switch (t) {
    case VK_DESCRIPTOR_TYPE_SAMPLER: return "sampler";
    case VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER: return "combinedImageSampler";
    case VK_DESCRIPTOR_TYPE_SAMPLED_IMAGE: return "sampledImage";
    case VK_DESCRIPTOR_TYPE_STORAGE_IMAGE: return "storageImage";
    case VK_DESCRIPTOR_TYPE_UNIFORM_TEXEL_BUFFER: return "uniformTexelBuffer";
    case VK_DESCRIPTOR_TYPE_STORAGE_TEXEL_BUFFER: return "storageTexelBuffer";
    case VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER: return "uniformBuffer";
    case VK_DESCRIPTOR_TYPE_STORAGE_BUFFER: return "storageBuffer";
    default: return "unknown";
  }
}

// ── CLI ──────────────────────────────────────────────────────────────────────

struct Options {
  std::string spvPath;
  std::string stage;       // compute | fragment | vertex | "" (auto)
  std::string entryPoint;  // "" (auto)
  std::string deviceFilter;
  std::string layoutPath;
  bool dumpIr = false;
  bool reflectOnly = false;
  bool listDevices = false;
};

void printUsage() {
  std::cerr
      << "Usage: vk-shader-isa --spv <file.spv> [--stage compute|fragment|vertex]\n"
      << "                     [--entry <name>] [--device <substr|index>]\n"
      << "                     [--layout <layout.json>] [--dump-ir] [--reflect-only] [--list-devices]\n";
}

bool parseArgs(int argc, char** argv, Options& opt) {
  for (int i = 1; i < argc; ++i) {
    std::string a = argv[i];
    auto needVal = [&](std::string& dst) -> bool {
      if (i + 1 >= argc) { std::cerr << "Missing value for " << a << "\n"; return false; }
      dst = argv[++i];
      return true;
    };
    if (a == "--spv") { if (!needVal(opt.spvPath)) return false; }
    else if (a == "--stage") { if (!needVal(opt.stage)) return false; opt.stage = toLower(opt.stage); }
    else if (a == "--entry") { if (!needVal(opt.entryPoint)) return false; }
    else if (a == "--device") { if (!needVal(opt.deviceFilter)) return false; }
    else if (a == "--layout") { if (!needVal(opt.layoutPath)) return false; }
    else if (a == "--dump-ir") { opt.dumpIr = true; }
    else if (a == "--reflect-only") { opt.reflectOnly = true; }
    else if (a == "--list-devices") { opt.listDevices = true; }
    else if (a == "-h" || a == "--help") { printUsage(); std::exit(0); }
    else { std::cerr << "Unknown argument: " << a << "\n"; return false; }
  }
  if (!opt.listDevices && opt.spvPath.empty()) {
    std::cerr << "Error: --spv <path> is required (or pass --list-devices).\n";
    return false;
  }
  if (!opt.stage.empty() && opt.stage != "compute" && opt.stage != "fragment" && opt.stage != "vertex") {
    std::cerr << "Error: invalid --stage '" << opt.stage << "' (expected compute, fragment, or vertex).\n";
    return false;
  }
  return true;
}

std::string stageFlagsToString(VkShaderStageFlags flags) {
  std::vector<std::string> parts;
  if (flags & VK_SHADER_STAGE_VERTEX_BIT) parts.push_back("vertex");
  if (flags & VK_SHADER_STAGE_TESSELLATION_CONTROL_BIT) parts.push_back("tessControl");
  if (flags & VK_SHADER_STAGE_TESSELLATION_EVALUATION_BIT) parts.push_back("tessEval");
  if (flags & VK_SHADER_STAGE_GEOMETRY_BIT) parts.push_back("geometry");
  if (flags & VK_SHADER_STAGE_FRAGMENT_BIT) parts.push_back("fragment");
  if (flags & VK_SHADER_STAGE_COMPUTE_BIT) parts.push_back("compute");
  if (parts.empty()) return "unknown";
  std::ostringstream o;
  for (size_t i = 0; i < parts.size(); ++i) { if (i) o << "|"; o << parts[i]; }
  return o.str();
}

} // namespace

int main(int argc, char** argv) {
  Options opt;
  if (!parseArgs(argc, argv, opt)) return 2;

  // 1. Load & reflect SPIR-V early (fast fail before Vulkan init).
  std::vector<uint32_t> spvWords;
  ReflectedModule reflected;
  SpvEntryPoint selectedEp;
  if (!opt.listDevices) {
    std::ifstream f(opt.spvPath, std::ios::binary | std::ios::ate);
    if (!f) {
      std::cerr << "Error: cannot open SPIR-V file '" << opt.spvPath << "'.\n";
      return 2;
    }
    auto byteSize = f.tellg();
    if (byteSize <= 0 || (byteSize % 4) != 0) {
      std::cerr << "Error: SPIR-V file '" << opt.spvPath << "' has invalid size " << byteSize << " (must be a non-empty multiple of 4 bytes).\n";
      return 2;
    }
    spvWords.resize(size_t(byteSize) / 4);
    f.seekg(0);
    f.read(reinterpret_cast<char*>(spvWords.data()), byteSize);

    std::string refErr;
    if (!reflectSpirv(spvWords, opt.stage, opt.entryPoint, reflected, selectedEp, refErr)) {
      std::cerr << "Error: SPIR-V reflection failed: " << refErr << "\n";
      return 2;
    }
    if (!opt.layoutPath.empty()) {
      reflected.bindings.clear();
      std::string layErr;
      if (!loadLayoutJson(opt.layoutPath, reflected.bindings, reflected.hasPushConstants, layErr)) {
        std::cerr << "Error: " << layErr << "\n";
        return 2;
      }
    }
    if (opt.reflectOnly) {
      uint32_t ver = spvWords[1];
      std::ostringstream ro;
      ro << "{\"version\":\"" << ((ver >> 16) & 0xffu) << "." << ((ver >> 8) & 0xffu) << "\"";
      ro << ",\"entryPoints\":[";
      for (size_t k = 0; k < reflected.entryPoints.size(); ++k) {
        if (k) ro << ",";
        const auto& ep = reflected.entryPoints[k];
        ro << "{\"stage\":" << jsonEscape(execModelToStage(ep.execModel))
           << ",\"name\":" << jsonEscape(ep.name) << "}";
      }
      ro << "],\"selectedEntryPoint\":{\"stage\":" << jsonEscape(execModelToStage(selectedEp.execModel))
         << ",\"name\":" << jsonEscape(selectedEp.name) << "}";
      ro << ",\"bindings\":[";
      for (size_t k = 0; k < reflected.bindings.size(); ++k) {
        if (k) ro << ",";
        const auto& b = reflected.bindings[k];
        ro << "{\"set\":" << b.set
           << ",\"binding\":" << b.binding
           << ",\"descriptorType\":" << jsonEscape(descriptorTypeName(b.type))
           << ",\"count\":" << b.count << "}";
      }
      ro << "],\"hasPushConstants\":" << (reflected.hasPushConstants ? "true" : "false");
      ro << ",\"writesFragDepth\":" << (reflected.writesFragDepth ? "true" : "false");
      ro << ",\"inputs\":[";
      bool firstIn = true;
      for (const auto& kv : reflected.inputs) {
        if (!firstIn) ro << ",";
        firstIn = false;
        ro << "{\"location\":" << kv.first << ",\"components\":" << kv.second.components << "}";
      }
      ro << "],\"outputs\":[";
      bool firstOut = true;
      for (const auto& kv : reflected.outputs) {
        if (!firstOut) ro << ",";
        firstOut = false;
        ro << "{\"location\":" << kv.first << ",\"components\":" << kv.second.components << "}";
      }
      ro << "]}\n";
      std::cout << ro.str();
      return 0;
    }
  }

  // 2. Create Vulkan instance (1.3 preferred, fallback to 1.1).
  uint32_t loaderVersion = VK_API_VERSION_1_0;
  auto pfnEnumVer = reinterpret_cast<PFN_vkEnumerateInstanceVersion>(
      vkGetInstanceProcAddr(nullptr, "vkEnumerateInstanceVersion"));
  if (pfnEnumVer) pfnEnumVer(&loaderVersion);
  uint32_t reqApi = std::min(loaderVersion, VK_API_VERSION_1_3);
  if (reqApi < VK_API_VERSION_1_1) {
    std::cerr << "Error: Vulkan 1.1+ is required for VK_KHR_pipeline_executable_properties (loader reports "
              << VK_API_VERSION_MAJOR(loaderVersion) << "." << VK_API_VERSION_MINOR(loaderVersion) << ").\n";
    return 1;
  }

  VkApplicationInfo appInfo{};
  appInfo.sType = VK_STRUCTURE_TYPE_APPLICATION_INFO;
  appInfo.pApplicationName = "vk-shader-isa";
  appInfo.applicationVersion = VK_MAKE_VERSION(1, 0, 0);
  appInfo.apiVersion = reqApi;

  VkInstanceCreateInfo instCi{};
  instCi.sType = VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO;
  instCi.pApplicationInfo = &appInfo;

  VkInstance instance = VK_NULL_HANDLE;
  VkResult res = vkCreateInstance(&instCi, nullptr, &instance);
  if (res != VK_SUCCESS) {
    std::cerr << "Error: vkCreateInstance failed (" << vkResultName(res)
              << "). Ensure Vulkan ICD/drivers are installed and accessible.\n";
    return 1;
  }

  auto cleanupInstance = [&]() {
    if (instance != VK_NULL_HANDLE) vkDestroyInstance(instance, nullptr);
  };

  // 3. Enumerate physical devices & check VK_KHR_pipeline_executable_properties.
  uint32_t devCount = 0;
  res = vkEnumeratePhysicalDevices(instance, &devCount, nullptr);
  if (res != VK_SUCCESS || devCount == 0) {
    std::cerr << "Error: no Vulkan physical devices found (" << vkResultName(res) << ").\n";
    cleanupInstance();
    return 1;
  }
  std::vector<VkPhysicalDevice> physDevs(devCount);
  vkEnumeratePhysicalDevices(instance, &devCount, physDevs.data());

  struct DevCandidate {
    uint32_t index = 0;
    VkPhysicalDevice handle = VK_NULL_HANDLE;
    VkPhysicalDeviceProperties props{};
    VkPhysicalDeviceDriverProperties driverProps{};
    bool hasExecExt = false;
    bool hasExecFeat = false;
  };

  std::vector<DevCandidate> candidates;
  for (uint32_t idx = 0; idx < devCount; ++idx) {
    DevCandidate c;
    c.index = idx;
    c.handle = physDevs[idx];

    VkPhysicalDeviceDriverProperties dp{};
    dp.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_DRIVER_PROPERTIES;
    VkPhysicalDeviceProperties2 p2{};
    p2.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2;
    p2.pNext = &dp;
    vkGetPhysicalDeviceProperties2(c.handle, &p2);
    c.props = p2.properties;
    c.driverProps = dp;

    uint32_t extCount = 0;
    vkEnumerateDeviceExtensionProperties(c.handle, nullptr, &extCount, nullptr);
    std::vector<VkExtensionProperties> exts(extCount);
    vkEnumerateDeviceExtensionProperties(c.handle, nullptr, &extCount, exts.data());
    for (const auto& e : exts) {
      if (std::strcmp(e.extensionName, VK_KHR_PIPELINE_EXECUTABLE_PROPERTIES_EXTENSION_NAME) == 0) {
        c.hasExecExt = true;
        break;
      }
    }

    if (c.hasExecExt) {
      VkPhysicalDevicePipelineExecutablePropertiesFeaturesKHR execFeat{};
      execFeat.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PIPELINE_EXECUTABLE_PROPERTIES_FEATURES_KHR;
      VkPhysicalDeviceFeatures2 f2{};
      f2.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2;
      f2.pNext = &execFeat;
      vkGetPhysicalDeviceFeatures2(c.handle, &f2);
      c.hasExecFeat = (execFeat.pipelineExecutableInfo == VK_TRUE);
    }

    candidates.push_back(c);
  }

  if (opt.listDevices) {
    std::cout << "{\"devices\":[";
    for (size_t k = 0; k < candidates.size(); ++k) {
      const auto& c = candidates[k];
      if (k) std::cout << ",";
      std::cout << "{\"index\":" << c.index
                << ",\"name\":" << jsonEscape(c.props.deviceName)
                << ",\"vendorId\":" << c.props.vendorID
                << ",\"discrete\":" << (c.props.deviceType == VK_PHYSICAL_DEVICE_TYPE_DISCRETE_GPU ? "true" : "false")
                << ",\"driverName\":" << jsonEscape(c.driverProps.driverName)
                << ",\"driverInfo\":" << jsonEscape(c.driverProps.driverInfo)
                << ",\"pipelineExecutableProperties\":" << ((c.hasExecExt && c.hasExecFeat) ? "true" : "false")
                << "}";
    }
    std::cout << "]}\n";
    cleanupInstance();
    return 0;
  }

  // Pick best device (respecting --device if given).
  const DevCandidate* chosen = nullptr;
  auto scoreDevice = [](const DevCandidate& c) -> int {
    if (!c.hasExecExt || !c.hasExecFeat) return -1;
    int s = 10;
    if (c.props.deviceType == VK_PHYSICAL_DEVICE_TYPE_DISCRETE_GPU) s += 100;
    if (c.props.vendorID == 0x10de) s += 50; // Prefer NVIDIA discrete GPU when multiple GPUs present
    return s;
  };

  if (!opt.deviceFilter.empty()) {
    bool isNum = std::all_of(opt.deviceFilter.begin(), opt.deviceFilter.end(), ::isdigit);
    std::string needle = toLower(opt.deviceFilter);
    for (const auto& c : candidates) {
      bool match = isNum ? (c.index == uint32_t(std::stoul(opt.deviceFilter)))
                         : (toLower(c.props.deviceName).find(needle) != std::string::npos ||
                            toLower(c.driverProps.driverName).find(needle) != std::string::npos);
      if (match) {
        if (!c.hasExecExt || !c.hasExecFeat) {
          std::cerr << "Error: matched Vulkan device '" << c.props.deviceName
                    << "' does not support VK_KHR_pipeline_executable_properties.\n";
          cleanupInstance();
          return 1;
        }
        chosen = &c;
        break;
      }
    }
    if (!chosen) {
      std::cerr << "Error: no Vulkan device matched --device '" << opt.deviceFilter
                << "'. Run with --list-devices to inspect available GPUs.\n";
      cleanupInstance();
      return 1;
    }
  } else {
    int best = -1;
    for (const auto& c : candidates) {
      int s = scoreDevice(c);
      if (s > best) { best = s; chosen = &c; }
    }
    if (!chosen) {
      std::cerr << "Error: no Vulkan physical device supports VK_KHR_pipeline_executable_properties "
                << "(pipelineExecutableInfo=VK_TRUE). Checked " << candidates.size() << " device(s).\n";
      cleanupInstance();
      return 1;
    }
  }

  // 4. Create logical device with VK_KHR_pipeline_executable_properties + supported shader features.
  uint32_t qfCount = 0;
  vkGetPhysicalDeviceQueueFamilyProperties(chosen->handle, &qfCount, nullptr);
  std::vector<VkQueueFamilyProperties> qfs(qfCount);
  vkGetPhysicalDeviceQueueFamilyProperties(chosen->handle, &qfCount, qfs.data());
  uint32_t qfIndex = 0;
  for (uint32_t q = 0; q < qfCount; ++q) {
    if ((qfs[q].queueFlags & (VK_QUEUE_GRAPHICS_BIT | VK_QUEUE_COMPUTE_BIT)) ==
        (VK_QUEUE_GRAPHICS_BIT | VK_QUEUE_COMPUTE_BIT)) {
      qfIndex = q;
      break;
    }
  }

  float qPrio = 1.0f;
  VkDeviceQueueCreateInfo qCi{};
  qCi.sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO;
  qCi.queueFamilyIndex = qfIndex;
  qCi.queueCount = 1;
  qCi.pQueuePriorities = &qPrio;

  // Query supported features so we enable only what this GPU actually supports.
  VkPhysicalDeviceVulkan13Features sup13{};
  sup13.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_3_FEATURES;
  VkPhysicalDeviceVulkan12Features sup12{};
  sup12.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_2_FEATURES;
  VkPhysicalDeviceVulkan11Features sup11{};
  sup11.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_1_FEATURES;
  VkPhysicalDeviceFeatures2 sup2{};
  sup2.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2;

  uint32_t devApi = std::min(reqApi, chosen->props.apiVersion);
  if (devApi >= VK_API_VERSION_1_2) {
    sup2.pNext = &sup11;
    sup11.pNext = &sup12;
    if (devApi >= VK_API_VERSION_1_3) sup12.pNext = &sup13;
  }
  vkGetPhysicalDeviceFeatures2(chosen->handle, &sup2);

  // Build clean enabled feature chain.
  VkPhysicalDevicePipelineExecutablePropertiesFeaturesKHR enExec{};
  enExec.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PIPELINE_EXECUTABLE_PROPERTIES_FEATURES_KHR;
  enExec.pipelineExecutableInfo = VK_TRUE;

  VkPhysicalDeviceVulkan13Features en13{};
  en13.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_3_FEATURES;
  en13.subgroupSizeControl = sup13.subgroupSizeControl;
  en13.computeFullSubgroups = sup13.computeFullSubgroups;
  en13.shaderDemoteToHelperInvocation = sup13.shaderDemoteToHelperInvocation;
  en13.shaderTerminateInvocation = sup13.shaderTerminateInvocation;
  en13.shaderZeroInitializeWorkgroupMemory = sup13.shaderZeroInitializeWorkgroupMemory;
  en13.maintenance4 = sup13.maintenance4;

  VkPhysicalDeviceVulkan12Features en12{};
  en12.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_2_FEATURES;
  en12.storageBuffer8BitAccess = sup12.storageBuffer8BitAccess;
  en12.uniformAndStorageBuffer8BitAccess = sup12.uniformAndStorageBuffer8BitAccess;
  en12.shaderFloat16 = sup12.shaderFloat16;
  en12.shaderInt8 = sup12.shaderInt8;
  en12.scalarBlockLayout = sup12.scalarBlockLayout;
  en12.uniformBufferStandardLayout = sup12.uniformBufferStandardLayout;
  en12.shaderSubgroupExtendedTypes = sup12.shaderSubgroupExtendedTypes;
  en12.vulkanMemoryModel = sup12.vulkanMemoryModel;
  en12.vulkanMemoryModelDeviceScope = sup12.vulkanMemoryModelDeviceScope;
  en12.runtimeDescriptorArray = sup12.runtimeDescriptorArray;
  en12.subgroupBroadcastDynamicId = sup12.subgroupBroadcastDynamicId;

  VkPhysicalDeviceVulkan11Features en11{};
  en11.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_1_FEATURES;
  en11.storageBuffer16BitAccess = sup11.storageBuffer16BitAccess;
  en11.uniformAndStorageBuffer16BitAccess = sup11.uniformAndStorageBuffer16BitAccess;
  en11.storagePushConstant16 = sup11.storagePushConstant16;
  en11.storageInputOutput16 = sup11.storageInputOutput16;

  VkPhysicalDeviceFeatures2 en2{};
  en2.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2;
  en2.features = sup2.features;
  // Keep robustness off so statistics reflect standard codegen.
  en2.features.robustBufferAccess = VK_FALSE;
  en2.pNext = &enExec;
  if (devApi >= VK_API_VERSION_1_2) {
    enExec.pNext = &en11;
    en11.pNext = &en12;
    if (devApi >= VK_API_VERSION_1_3) en12.pNext = &en13;
  }

  const char* devExts[] = { VK_KHR_PIPELINE_EXECUTABLE_PROPERTIES_EXTENSION_NAME };
  VkDeviceCreateInfo devCi{};
  devCi.sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO;
  devCi.pNext = &en2;
  devCi.queueCreateInfoCount = 1;
  devCi.pQueueCreateInfos = &qCi;
  devCi.enabledExtensionCount = 1;
  devCi.ppEnabledExtensionNames = devExts;

  VkDevice device = VK_NULL_HANDLE;
  res = vkCreateDevice(chosen->handle, &devCi, nullptr, &device);
  if (res != VK_SUCCESS) {
    std::cerr << "Error: vkCreateDevice failed on '" << chosen->props.deviceName
              << "' (" << vkResultName(res) << ").\n";
    cleanupInstance();
    return 1;
  }

  auto pfnGetProps = reinterpret_cast<PFN_vkGetPipelineExecutablePropertiesKHR>(
      vkGetDeviceProcAddr(device, "vkGetPipelineExecutablePropertiesKHR"));
  auto pfnGetStats = reinterpret_cast<PFN_vkGetPipelineExecutableStatisticsKHR>(
      vkGetDeviceProcAddr(device, "vkGetPipelineExecutableStatisticsKHR"));
  auto pfnGetIRs = reinterpret_cast<PFN_vkGetPipelineExecutableInternalRepresentationsKHR>(
      vkGetDeviceProcAddr(device, "vkGetPipelineExecutableInternalRepresentationsKHR"));

  if (!pfnGetProps || !pfnGetStats || (opt.dumpIr && !pfnGetIRs)) {
    std::cerr << "Error: failed to resolve VK_KHR_pipeline_executable_properties entry points.\n";
    vkDestroyDevice(device, nullptr);
    cleanupInstance();
    return 1;
  }

  // 5. Build reflected VkDescriptorSetLayouts & VkPipelineLayout.
  uint32_t maxSet = 0;
  bool hasAnyBinding = !reflected.bindings.empty();
  for (const auto& b : reflected.bindings) maxSet = std::max(maxSet, b.set);

  std::vector<VkDescriptorSetLayout> setLayouts;
  if (hasAnyBinding) {
    setLayouts.resize(maxSet + 1, VK_NULL_HANDLE);
    for (uint32_t s = 0; s <= maxSet; ++s) {
      std::vector<VkDescriptorSetLayoutBinding> lbs;
      for (const auto& b : reflected.bindings) {
        if (b.set != s) continue;
        VkDescriptorSetLayoutBinding lb{};
        lb.binding = b.binding;
        lb.descriptorType = b.type;
        lb.descriptorCount = b.count;
        lb.stageFlags = VK_SHADER_STAGE_ALL;
        lbs.push_back(lb);
      }
      VkDescriptorSetLayoutCreateInfo dslCi{};
      dslCi.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO;
      dslCi.bindingCount = uint32_t(lbs.size());
      dslCi.pBindings = lbs.empty() ? nullptr : lbs.data();
      res = vkCreateDescriptorSetLayout(device, &dslCi, nullptr, &setLayouts[s]);
      if (res != VK_SUCCESS) {
        std::cerr << "Error: vkCreateDescriptorSetLayout failed for set " << s << " (" << vkResultName(res) << ").\n";
        for (auto l : setLayouts) if (l) vkDestroyDescriptorSetLayout(device, l, nullptr);
        vkDestroyDevice(device, nullptr);
        cleanupInstance();
        return 1;
      }
    }
  }

  VkPushConstantRange pcRange{};
  pcRange.stageFlags = VK_SHADER_STAGE_ALL;
  pcRange.offset = 0;
  pcRange.size = 128u;

  VkPipelineLayoutCreateInfo plCi{};
  plCi.sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO;
  plCi.setLayoutCount = uint32_t(setLayouts.size());
  plCi.pSetLayouts = setLayouts.empty() ? nullptr : setLayouts.data();
  if (reflected.hasPushConstants && pcRange.size > 0) {
    plCi.pushConstantRangeCount = 1;
    plCi.pPushConstantRanges = &pcRange;
  }

  VkPipelineLayout pipeLayout = VK_NULL_HANDLE;
  res = vkCreatePipelineLayout(device, &plCi, nullptr, &pipeLayout);
  if (res != VK_SUCCESS) {
    std::cerr << "Error: vkCreatePipelineLayout failed (" << vkResultName(res) << ").\n";
    for (auto l : setLayouts) if (l) vkDestroyDescriptorSetLayout(device, l, nullptr);
    vkDestroyDevice(device, nullptr);
    cleanupInstance();
    return 1;
  }

  // 6. Create shader module(s) & pipeline with CAPTURE_STATISTICS_BIT_KHR.
  VkShaderModuleCreateInfo smCi{};
  smCi.sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO;
  smCi.codeSize = spvWords.size() * sizeof(uint32_t);
  smCi.pCode = spvWords.data();

  VkShaderModule shaderMod = VK_NULL_HANDLE;
  res = vkCreateShaderModule(device, &smCi, nullptr, &shaderMod);
  if (res != VK_SUCCESS) {
    std::cerr << "Error: vkCreateShaderModule failed (" << vkResultName(res) << ").\n";
    vkDestroyPipelineLayout(device, pipeLayout, nullptr);
    for (auto l : setLayouts) if (l) vkDestroyDescriptorSetLayout(device, l, nullptr);
    vkDestroyDevice(device, nullptr);
    cleanupInstance();
    return 1;
  }

  VkPipelineCreateFlags capFlags = VK_PIPELINE_CREATE_CAPTURE_STATISTICS_BIT_KHR;
  if (opt.dumpIr) capFlags |= VK_PIPELINE_CREATE_CAPTURE_INTERNAL_REPRESENTATIONS_BIT_KHR;

  VkPipeline pipeline = VK_NULL_HANDLE;
  VkRenderPass renderPass = VK_NULL_HANDLE;
  VkShaderModule dummyVsMod = VK_NULL_HANDLE;

  std::string actualStage = execModelToStage(selectedEp.execModel);

  if (selectedEp.execModel == EXEC_MODEL_GLCOMPUTE) {
    VkComputePipelineCreateInfo cpCi{};
    cpCi.sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO;
    cpCi.flags = capFlags;
    cpCi.stage.sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO;
    cpCi.stage.stage = VK_SHADER_STAGE_COMPUTE_BIT;
    cpCi.stage.module = shaderMod;
    cpCi.stage.pName = selectedEp.name.c_str();
    cpCi.layout = pipeLayout;

    res = vkCreateComputePipelines(device, VK_NULL_HANDLE, 1, &cpCi, nullptr, &pipeline);
  } else {
    // Graphics pipeline (fragment or vertex).
    uint32_t colorCount = 0;
    if (selectedEp.execModel == EXEC_MODEL_FRAGMENT) {
      if (!reflected.outputs.empty()) {
        colorCount = reflected.outputs.rbegin()->first + 1;
      } else if (!reflected.writesFragDepth) {
        colorCount = 1;
      }
    }

    std::vector<VkAttachmentDescription> atts;
    std::vector<VkAttachmentReference> colorRefs;
    for (uint32_t c = 0; c < colorCount; ++c) {
      VkAttachmentDescription ad{};
      ad.format = reflected.outputs.count(c) ? formatForIo(reflected.outputs[c]) : VK_FORMAT_R16G16B16A16_SFLOAT;
      ad.samples = VK_SAMPLE_COUNT_1_BIT;
      ad.loadOp = VK_ATTACHMENT_LOAD_OP_DONT_CARE;
      ad.storeOp = VK_ATTACHMENT_STORE_OP_STORE;
      ad.stencilLoadOp = VK_ATTACHMENT_LOAD_OP_DONT_CARE;
      ad.stencilStoreOp = VK_ATTACHMENT_STORE_OP_DONT_CARE;
      ad.initialLayout = VK_IMAGE_LAYOUT_UNDEFINED;
      ad.finalLayout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL;
      atts.push_back(ad);

      VkAttachmentReference ref{};
      ref.attachment = c;
      ref.layout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL;
      colorRefs.push_back(ref);
    }

    VkAttachmentReference depthRef{};
    if (reflected.writesFragDepth) {
      VkAttachmentDescription dd{};
      dd.format = VK_FORMAT_D32_SFLOAT;
      dd.samples = VK_SAMPLE_COUNT_1_BIT;
      dd.loadOp = VK_ATTACHMENT_LOAD_OP_DONT_CARE;
      dd.storeOp = VK_ATTACHMENT_STORE_OP_STORE;
      dd.stencilLoadOp = VK_ATTACHMENT_LOAD_OP_DONT_CARE;
      dd.stencilStoreOp = VK_ATTACHMENT_STORE_OP_DONT_CARE;
      dd.initialLayout = VK_IMAGE_LAYOUT_UNDEFINED;
      dd.finalLayout = VK_IMAGE_LAYOUT_DEPTH_STENCIL_ATTACHMENT_OPTIMAL;
      depthRef.attachment = uint32_t(atts.size());
      depthRef.layout = VK_IMAGE_LAYOUT_DEPTH_STENCIL_ATTACHMENT_OPTIMAL;
      atts.push_back(dd);
    }

    VkSubpassDescription subpass{};
    subpass.pipelineBindPoint = VK_PIPELINE_BIND_POINT_GRAPHICS;
    subpass.colorAttachmentCount = uint32_t(colorRefs.size());
    subpass.pColorAttachments = colorRefs.empty() ? nullptr : colorRefs.data();
    if (reflected.writesFragDepth) subpass.pDepthStencilAttachment = &depthRef;

    VkRenderPassCreateInfo rpCi{};
    rpCi.sType = VK_STRUCTURE_TYPE_RENDER_PASS_CREATE_INFO;
    rpCi.attachmentCount = uint32_t(atts.size());
    rpCi.pAttachments = atts.empty() ? nullptr : atts.data();
    rpCi.subpassCount = 1;
    rpCi.pSubpasses = &subpass;
    res = vkCreateRenderPass(device, &rpCi, nullptr, &renderPass);
    if (res != VK_SUCCESS) {
      std::cerr << "Error: vkCreateRenderPass failed (" << vkResultName(res) << ").\n";
      vkDestroyShaderModule(device, shaderMod, nullptr);
      vkDestroyPipelineLayout(device, pipeLayout, nullptr);
      for (auto l : setLayouts) if (l) vkDestroyDescriptorSetLayout(device, l, nullptr);
      vkDestroyDevice(device, nullptr);
      cleanupInstance();
      return 1;
    }

    std::vector<VkPipelineShaderStageCreateInfo> stages;
    std::vector<VkVertexInputBindingDescription> viBindings;
    std::vector<VkVertexInputAttributeDescription> viAttrs;

    if (selectedEp.execModel == EXEC_MODEL_FRAGMENT) {
      auto dummyVsSpv = buildDummyVertexSpirv(reflected.inputs);
      VkShaderModuleCreateInfo dvsCi{};
      dvsCi.sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO;
      dvsCi.codeSize = dummyVsSpv.size() * sizeof(uint32_t);
      dvsCi.pCode = dummyVsSpv.data();
      res = vkCreateShaderModule(device, &dvsCi, nullptr, &dummyVsMod);
      if (res != VK_SUCCESS) {
        std::cerr << "Error: failed to create synthetic vertex shader (" << vkResultName(res) << ").\n";
        vkDestroyRenderPass(device, renderPass, nullptr);
        vkDestroyShaderModule(device, shaderMod, nullptr);
        vkDestroyPipelineLayout(device, pipeLayout, nullptr);
        for (auto l : setLayouts) if (l) vkDestroyDescriptorSetLayout(device, l, nullptr);
        vkDestroyDevice(device, nullptr);
        cleanupInstance();
        return 1;
      }

      VkPipelineShaderStageCreateInfo vsStage{};
      vsStage.sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO;
      vsStage.stage = VK_SHADER_STAGE_VERTEX_BIT;
      vsStage.module = dummyVsMod;
      vsStage.pName = "main";
      stages.push_back(vsStage);

      VkPipelineShaderStageCreateInfo fsStage{};
      fsStage.sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO;
      fsStage.stage = VK_SHADER_STAGE_FRAGMENT_BIT;
      fsStage.module = shaderMod;
      fsStage.pName = selectedEp.name.c_str();
      stages.push_back(fsStage);
    } else {
      // Vertex shader only.
      VkPipelineShaderStageCreateInfo vsStage{};
      vsStage.sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO;
      vsStage.stage = VK_SHADER_STAGE_VERTEX_BIT;
      vsStage.module = shaderMod;
      vsStage.pName = selectedEp.name.c_str();
      stages.push_back(vsStage);

      if (!reflected.inputs.empty()) {
        uint32_t offset = 0;
        for (const auto& kv : reflected.inputs) {
          VkVertexInputAttributeDescription a{};
          a.location = kv.first;
          a.binding = 0;
          a.format = formatForIo(kv.second);
          a.offset = offset;
          viAttrs.push_back(a);
          offset += 16;
        }
        VkVertexInputBindingDescription b{};
        b.binding = 0;
        b.stride = offset;
        b.inputRate = VK_VERTEX_INPUT_RATE_VERTEX;
        viBindings.push_back(b);
      }
    }

    VkPipelineVertexInputStateCreateInfo viState{};
    viState.sType = VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO;
    viState.vertexBindingDescriptionCount = uint32_t(viBindings.size());
    viState.pVertexBindingDescriptions = viBindings.empty() ? nullptr : viBindings.data();
    viState.vertexAttributeDescriptionCount = uint32_t(viAttrs.size());
    viState.pVertexAttributeDescriptions = viAttrs.empty() ? nullptr : viAttrs.data();

    VkPipelineInputAssemblyStateCreateInfo iaState{};
    iaState.sType = VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO;
    iaState.topology = VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST;

    VkViewport vp{0.f, 0.f, 1920.f, 1080.f, 0.f, 1.f};
    VkRect2D sc{{0, 0}, {1920, 1080}};
    VkPipelineViewportStateCreateInfo vpState{};
    vpState.sType = VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO;
    vpState.viewportCount = 1;
    vpState.pViewports = &vp;
    vpState.scissorCount = 1;
    vpState.pScissors = &sc;

    VkPipelineRasterizationStateCreateInfo rsState{};
    rsState.sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO;
    rsState.polygonMode = VK_POLYGON_MODE_FILL;
    rsState.cullMode = VK_CULL_MODE_NONE;
    rsState.frontFace = VK_FRONT_FACE_COUNTER_CLOCKWISE;
    rsState.lineWidth = 1.0f;
    rsState.rasterizerDiscardEnable = (selectedEp.execModel == EXEC_MODEL_VERTEX) ? VK_TRUE : VK_FALSE;

    VkPipelineMultisampleStateCreateInfo msState{};
    msState.sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO;
    msState.rasterizationSamples = VK_SAMPLE_COUNT_1_BIT;

    VkPipelineDepthStencilStateCreateInfo dsState{};
    dsState.sType = VK_STRUCTURE_TYPE_PIPELINE_DEPTH_STENCIL_STATE_CREATE_INFO;
    dsState.depthTestEnable = reflected.writesFragDepth ? VK_TRUE : VK_FALSE;
    dsState.depthWriteEnable = reflected.writesFragDepth ? VK_TRUE : VK_FALSE;
    dsState.depthCompareOp = VK_COMPARE_OP_ALWAYS;

    std::vector<VkPipelineColorBlendAttachmentState> blendAtts(colorCount);
    for (auto& ba : blendAtts) {
      ba.colorWriteMask = VK_COLOR_COMPONENT_R_BIT | VK_COLOR_COMPONENT_G_BIT |
                          VK_COLOR_COMPONENT_B_BIT | VK_COLOR_COMPONENT_A_BIT;
    }
    VkPipelineColorBlendStateCreateInfo cbState{};
    cbState.sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO;
    cbState.attachmentCount = uint32_t(blendAtts.size());
    cbState.pAttachments = blendAtts.empty() ? nullptr : blendAtts.data();

    VkGraphicsPipelineCreateInfo gpCi{};
    gpCi.sType = VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO;
    gpCi.flags = capFlags;
    gpCi.stageCount = uint32_t(stages.size());
    gpCi.pStages = stages.data();
    gpCi.pVertexInputState = &viState;
    gpCi.pInputAssemblyState = &iaState;
    gpCi.pViewportState = &vpState;
    gpCi.pRasterizationState = &rsState;
    gpCi.pMultisampleState = &msState;
    gpCi.pDepthStencilState = reflected.writesFragDepth ? &dsState : nullptr;
    gpCi.pColorBlendState = &cbState;
    gpCi.layout = pipeLayout;
    gpCi.renderPass = renderPass;
    gpCi.subpass = 0;

    res = vkCreateGraphicsPipelines(device, VK_NULL_HANDLE, 1, &gpCi, nullptr, &pipeline);
  }

  if (res != VK_SUCCESS || pipeline == VK_NULL_HANDLE) {
    std::cerr << "Error: pipeline creation failed for stage '" << actualStage
              << "' entry '" << selectedEp.name << "' (" << vkResultName(res) << ").\n";
    if (dummyVsMod) vkDestroyShaderModule(device, dummyVsMod, nullptr);
    if (renderPass) vkDestroyRenderPass(device, renderPass, nullptr);
    vkDestroyShaderModule(device, shaderMod, nullptr);
    vkDestroyPipelineLayout(device, pipeLayout, nullptr);
    for (auto l : setLayouts) if (l) vkDestroyDescriptorSetLayout(device, l, nullptr);
    vkDestroyDevice(device, nullptr);
    cleanupInstance();
    return 1;
  }

  // 7. Query VK_KHR_pipeline_executable_properties / statistics / internal representations.
  VkPipelineInfoKHR pipeInfo{};
  pipeInfo.sType = VK_STRUCTURE_TYPE_PIPELINE_INFO_KHR;
  pipeInfo.pipeline = pipeline;

  uint32_t execCount = 0;
  res = pfnGetProps(device, &pipeInfo, &execCount, nullptr);
  if (res != VK_SUCCESS) {
    std::cerr << "Error: vkGetPipelineExecutablePropertiesKHR failed (" << vkResultName(res) << ").\n";
    vkDestroyPipeline(device, pipeline, nullptr);
    if (dummyVsMod) vkDestroyShaderModule(device, dummyVsMod, nullptr);
    if (renderPass) vkDestroyRenderPass(device, renderPass, nullptr);
    vkDestroyShaderModule(device, shaderMod, nullptr);
    vkDestroyPipelineLayout(device, pipeLayout, nullptr);
    for (auto l : setLayouts) if (l) vkDestroyDescriptorSetLayout(device, l, nullptr);
    vkDestroyDevice(device, nullptr);
    cleanupInstance();
    return 1;
  }

  std::vector<VkPipelineExecutablePropertiesKHR> execProps(execCount);
  for (auto& e : execProps) e.sType = VK_STRUCTURE_TYPE_PIPELINE_EXECUTABLE_PROPERTIES_KHR;
  pfnGetProps(device, &pipeInfo, &execCount, execProps.data());

  // Determine target stage bit so for fragment pipelines we tag the synthetic VS clearly.
  VkShaderStageFlags targetStageBit =
      (selectedEp.execModel == EXEC_MODEL_GLCOMPUTE) ? VK_SHADER_STAGE_COMPUTE_BIT
      : (selectedEp.execModel == EXEC_MODEL_FRAGMENT) ? VK_SHADER_STAGE_FRAGMENT_BIT
                                                      : VK_SHADER_STAGE_VERTEX_BIT;

  // 8. Emit compact deterministic JSON.
  std::ostringstream out;
  out << "{";
  out << "\"device\":" << jsonEscape(chosen->props.deviceName);
  out << ",\"vendorId\":" << chosen->props.vendorID;
  out << ",\"driver\":" << jsonEscape(std::string(chosen->driverProps.driverName) + " " + chosen->driverProps.driverInfo);
  out << ",\"stage\":" << jsonEscape(actualStage);
  out << ",\"entryPoint\":" << jsonEscape(selectedEp.name);
  out << ",\"reflectedBindings\":" << reflected.bindings.size();
  out << ",\"executables\":[";

  bool firstExec = true;
  for (uint32_t eIdx = 0; eIdx < execCount; ++eIdx) {
    const auto& ep = execProps[eIdx];
    // For fragment inspection, skip the synthetic dummy vertex executable so callers see the target stage.
    if (selectedEp.execModel == EXEC_MODEL_FRAGMENT && !(ep.stages & targetStageBit)) {
      continue;
    }

    VkPipelineExecutableInfoKHR ei{};
    ei.sType = VK_STRUCTURE_TYPE_PIPELINE_EXECUTABLE_INFO_KHR;
    ei.pipeline = pipeline;
    ei.executableIndex = eIdx;

    uint32_t statCount = 0;
    pfnGetStats(device, &ei, &statCount, nullptr);
    std::vector<VkPipelineExecutableStatisticKHR> stats(statCount);
    for (auto& s : stats) s.sType = VK_STRUCTURE_TYPE_PIPELINE_EXECUTABLE_STATISTIC_KHR;
    if (statCount > 0) pfnGetStats(device, &ei, &statCount, stats.data());

    NormalizedStats norm;
    std::ostringstream rawStats;
    rawStats << "{";
    for (uint32_t sIdx = 0; sIdx < statCount; ++sIdx) {
      const auto& st = stats[sIdx];
      if (sIdx) rawStats << ",";
      std::string sName = st.name;
      rawStats << jsonEscape(sName) << ":";
      double numVal = 0.0;
      uint64_t rawU64 = 0;
      bool isNum = true;
      bool isU64 = false;
      switch (st.format) {
        case VK_PIPELINE_EXECUTABLE_STATISTIC_FORMAT_BOOL32_KHR:
          rawStats << (st.value.b32 ? "true" : "false");
          isNum = false;
          break;
        case VK_PIPELINE_EXECUTABLE_STATISTIC_FORMAT_INT64_KHR:
          rawStats << st.value.i64;
          numVal = double(st.value.i64);
          break;
        case VK_PIPELINE_EXECUTABLE_STATISTIC_FORMAT_UINT64_KHR:
          rawStats << st.value.u64;
          numVal = double(st.value.u64);
          rawU64 = st.value.u64;
          isU64 = true;
          break;
        case VK_PIPELINE_EXECUTABLE_STATISTIC_FORMAT_FLOAT64_KHR:
          rawStats << std::setprecision(12) << st.value.f64;
          numVal = st.value.f64;
          break;
        default:
          rawStats << "null";
          isNum = false;
      }
      if (isNum) normalizeStat(sName, numVal, rawU64, isU64, chosen->props.vendorID, norm);
    }
    rawStats << "}";

    // Finalize normalized fields across vendors:
    // - Intel VRT reports GRF registers=0 alongside Max live registers>0.
    if ((!norm.registers.has_value() || *norm.registers == 0.0) &&
        norm.maxLiveRegisters.has_value() && *norm.maxLiveRegisters > 0.0) {
      norm.registers = norm.maxLiveRegisters;
    }
    // - NVIDIA Ampere/Ada/Blackwell SASS instructions are fixed 128-bit (16-byte) words;
    //   when the driver reports Binary Size without an explicit instruction count, derive it.
    if (!norm.instructionCount.has_value() && norm.binarySizeBytes.has_value() &&
        chosen->props.vendorID == 0x10de) {
      norm.instructionCount = *norm.binarySizeBytes / 16.0;
      norm.instructionCountSource = "binarySize/16";
    }

    if (!firstExec) out << ",";
    firstExec = false;

    out << "{";
    out << "\"name\":" << jsonEscape(ep.name);
    out << ",\"description\":" << jsonEscape(ep.description);
    out << ",\"stages\":" << jsonEscape(stageFlagsToString(ep.stages));
    out << ",\"subgroupSize\":" << ep.subgroupSize;
    auto optNum = [&](const char* key, const std::optional<double>& v) {
      out << ",\"" << key << "\":";
      if (v.has_value()) out << std::setprecision(12) << *v;
      else out << "null";
    };
    optNum("registers", norm.registers);
    optNum("vgprs", norm.registers);
    optNum("localMemoryBytes", norm.localMemoryBytes);
    optNum("spillCount", norm.spillCount);
    optNum("spillBytes", norm.spillBytes);
    optNum("stackBytes", norm.stackBytes);
    optNum("sharedMemoryBytes", norm.sharedMemoryBytes);
    optNum("binarySizeBytes", norm.binarySizeBytes);
    optNum("instructionCount", norm.instructionCount);
    out << ",\"instructionCountSource\":"
        << (norm.instructionCountSource.empty() ? "null" : jsonEscape(norm.instructionCountSource));
    optNum("occupancyPct", norm.occupancyPct);
    out << ",\"statistics\":" << rawStats.str();

    if (opt.dumpIr && pfnGetIRs) {
      uint32_t irCount = 0;
      pfnGetIRs(device, &ei, &irCount, nullptr);
      std::vector<VkPipelineExecutableInternalRepresentationKHR> irs(irCount);
      for (auto& ir : irs) ir.sType = VK_STRUCTURE_TYPE_PIPELINE_EXECUTABLE_INTERNAL_REPRESENTATION_KHR;
      if (irCount > 0) pfnGetIRs(device, &ei, &irCount, irs.data());

      std::vector<std::vector<char>> buffers(irCount);
      for (uint32_t k = 0; k < irCount; ++k) {
        if (irs[k].dataSize > 0) {
          buffers[k].resize(irs[k].dataSize);
          irs[k].pData = buffers[k].data();
        }
      }
      if (irCount > 0) pfnGetIRs(device, &ei, &irCount, irs.data());

      out << ",\"internalRepresentations\":[";
      for (uint32_t k = 0; k < irCount; ++k) {
        if (k) out << ",";
        out << "{\"name\":" << jsonEscape(irs[k].name)
            << ",\"description\":" << jsonEscape(irs[k].description)
            << ",\"isText\":" << (irs[k].isText ? "true" : "false")
            << ",\"dataSize\":" << irs[k].dataSize;
        if (irs[k].isText && !buffers[k].empty()) {
          size_t len = buffers[k].size();
          while (len > 0 && buffers[k][len - 1] == '\0') --len;
          out << ",\"text\":" << jsonEscape(std::string(buffers[k].data(), len));
        }
        out << "}";
      }
      out << "]";
    }

    out << "}";
  }

  out << "]}\n";
  std::cout << out.str();

  // Cleanup
  vkDestroyPipeline(device, pipeline, nullptr);
  if (dummyVsMod) vkDestroyShaderModule(device, dummyVsMod, nullptr);
  if (renderPass) vkDestroyRenderPass(device, renderPass, nullptr);
  vkDestroyShaderModule(device, shaderMod, nullptr);
  vkDestroyPipelineLayout(device, pipeLayout, nullptr);
  for (auto l : setLayouts) if (l) vkDestroyDescriptorSetLayout(device, l, nullptr);
  vkDestroyDevice(device, nullptr);
  cleanupInstance();
  return 0;
}
