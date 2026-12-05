# Voxelwright's headless build of engine-sim (Ange Yaghi, MIT; see README.md).
# Builds the simulator core, the .mr scripting language and a command-line
# renderer. The Windows application, its UI and delta-studio are not vendored.
cmake_minimum_required(VERSION 3.16)
project(engine-sim CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if (NOT CMAKE_BUILD_TYPE)
    set(CMAKE_BUILD_TYPE Release)
endif ()

if (NOT MSVC)
    add_compile_options(-Wno-changes-meaning)
    # The vendored code is MSVC-first.
    add_compile_definitions("__forceinline=inline __attribute__((always_inline))")
endif ()

set(DEPS ${CMAKE_CURRENT_SOURCE_DIR}/dependencies/submodules)

# ---- simple-2d-constraint-solver
file(GLOB SCS_SRC ${DEPS}/simple-2d-constraint-solver/src/*.cpp)
add_library(simple-2d-constraint-solver STATIC ${SCS_SRC})

# ---- csv-io
file(GLOB CSV_SRC ${DEPS}/csv-io/src/*.cpp)
add_library(csv-io STATIC ${CSV_SRC})

# ---- piranha (scripting language)
find_package(FLEX REQUIRED)
find_package(BISON REQUIRED)
flex_target(lexer ${DEPS}/piranha/flex-bison/scanner.l
    ${CMAKE_CURRENT_BINARY_DIR}/scanner.auto.cpp
    DEFINES_FILE ${CMAKE_CURRENT_BINARY_DIR}/scanner.auto.h)
bison_target(parser ${DEPS}/piranha/flex-bison/specification.y
    ${CMAKE_CURRENT_BINARY_DIR}/parser.auto.cpp
    DEFINES_FILE ${CMAKE_CURRENT_BINARY_DIR}/parser.auto.h)
add_flex_bison_dependency(lexer parser)
file(GLOB PIRANHA_SRC ${DEPS}/piranha/src/*.cpp)
add_library(piranha STATIC ${PIRANHA_SRC} ${FLEX_lexer_OUTPUTS} ${BISON_parser_OUTPUTS})
target_include_directories(piranha PUBLIC
    ${CMAKE_CURRENT_BINARY_DIR}
    ${DEPS}/piranha/include
    ${DEPS}/piranha/dependencies/libraries/flex/include)

# ---- the simulator
file(GLOB ENGINE_SIM_SRC ${CMAKE_CURRENT_SOURCE_DIR}/src/*.cpp)
add_library(engine-sim STATIC ${ENGINE_SIM_SRC})
target_include_directories(engine-sim PUBLIC ${DEPS})
target_link_libraries(engine-sim simple-2d-constraint-solver csv-io)

# ---- .mr scripts to engines
file(GLOB SCRIPT_SRC ${CMAKE_CURRENT_SOURCE_DIR}/scripting/src/*.cpp)
add_library(engine-sim-script-interpreter STATIC ${SCRIPT_SRC})
target_include_directories(engine-sim-script-interpreter PUBLIC ${DEPS})
target_link_libraries(engine-sim-script-interpreter engine-sim piranha csv-io)

# ---- headless renderer
add_executable(engine-sim-render render/render.cpp)
target_link_libraries(engine-sim-render engine-sim-script-interpreter engine-sim)
target_compile_definitions(engine-sim-render PRIVATE
    ENGINE_SIM_ES_DIR="${CMAKE_CURRENT_SOURCE_DIR}/es/")
