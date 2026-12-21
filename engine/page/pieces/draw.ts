import type { Marcher } from '../march.ts'
import type { PieceIndirectCuller } from '../pieces-indirect.ts'
import type { PiecePipelines } from './pipelines.ts'
import type { Pieces } from './types.ts'
import type { PieceFrame } from './visibility.ts'

export function createPieceDraw(
  device: GPUDevice, march: Marcher, shared: GPUBindGroupLayout, frame: PieceFrame,
  pipelines: PiecePipelines, indirectCuller: PieceIndirectCuller,
) {
  const { visiblePieces, visibleFaces, visibleOffsets, visibleBinds, visibleOpaqueGlass, telemetry } = frame
  const { ensureGhostPipe, ensureProbePipelines } = pipelines
  let litMain: { panes: GPUTextureView; tubes: GPUBuffer; group: GPUBindGroup } | null = null
  let litRefl: { panes: GPUTextureView; tubes: GPUBuffer; group: GPUBindGroup } | null = null
  const litFor = (panes: GPUTextureView, tubes: GPUBuffer = frame.tubes) => {
    const isMain = tubes === march.tubeLights.buffer
    const cached = isMain ? litMain : litRefl
    if (cached && cached.panes === panes && cached.tubes === tubes) return cached.group
    const next = {
      panes,
      tubes,
      group: device.createBindGroup({
        layout: shared,
        entries: [
          { binding: 0, resource: { buffer: march.globals } },
          { binding: 1, resource: march.sun.all },
          { binding: 2, resource: panes },
          { binding: 3, resource: { buffer: march.localLights.buffer } },
          { binding: 4, resource: { buffer: tubes } },
          { binding: 5, resource: { buffer: march.knobs.buffer } },
        ],
      }),
    }
    if (isMain) litMain = next
    else litRefl = next
    return next.group
  }

  const passes: Pick<Pieces, 'record' | 'recordGlass' | 'probeSolid' | 'probeGlass'> = {
    record(pass) {
      if ((!frame.visibleCount && !frame.indirectDispatched) || !frame.panes) return
      if (!frame.pipes) return
      let indDraws = 0
      let dirDraws = 0
      const litBg = litFor(frame.panes)
      pass.setBindGroup(1, litBg)
      if (frame.indirectDispatched && frame.indirectSolidFaces > 0 && frame.indirectSolidBg && frame.indirectPipes) {
        pass.setPipeline(frame.indirectPipes[0])
        pass.setBindGroup(0, frame.indirectSolidBg)
        pass.drawIndirect(indirectCuller.solidDrawArgsBuffer, 0)
        indDraws++
      }
      if (frame.visibleCount > 0) {
        const solidPipe = frame.pipes[0]
        let activePipe: GPURenderPipeline = solidPipe
        pass.setPipeline(activePipe)
        let boundVbo: GPUBuffer | null = null
        for (let i = 0; i < frame.visibleCount; i++) {
          const faces = visibleFaces[i], opaqueGlass = visibleOpaqueGlass[i]
          const count = opaqueGlass ? faces.count : faces.count - faces.glass
          if (count > 0) {
            const wantPipe = visiblePieces[i].ghost ? (ensureGhostPipe(frame.writeVelocity, frame.alpha) ?? solidPipe) : solidPipe
            if (wantPipe !== activePipe) { pass.setPipeline(wantPipe); activePipe = wantPipe }
            pass.setBindGroup(0, visibleBinds[i], [visibleOffsets[i]])
            if (faces.faces !== boundVbo) {
              pass.setVertexBuffer(0, faces.faces)
              boundVbo = faces.faces
            }
            pass.draw(4, count, 0, faces.first)
            dirDraws++
          }
        }
      }
      telemetry.indirectDraws = indDraws
      telemetry.directDraws = dirDraws
    },
    recordGlass(pass) {
      if ((!frame.visibleCount && !frame.indirectDispatched) || !frame.panes) return
      // The glass of those that have any: its nearest pane's depth, what is behind it tinted, then what it adds of
      // itself. With mirrors off it is still seen through (#74): a pale face there was a car's every window opaque
      // from its own seat.
      if (frame.glass && frame.pipes) {
        pass.setBindGroup(1, litFor(frame.panes))
        const end = frame.mirrors ? 4 : 3
        if (frame.indirectDispatched && frame.indirectGlassFaces > 0 && frame.indirectGlassBg && frame.indirectPipes) {
          pass.setBindGroup(0, frame.indirectGlassBg)
          for (let pi = 1; pi < end; pi++) {
            pass.setPipeline(frame.indirectPipes[pi])
            pass.drawIndirect(indirectCuller.glassDrawArgsBuffer, 0)
            telemetry.indirectDraws++
          }
        }
        if (frame.visibleCount > 0) {
          for (let pi = 1; pi < end; pi++) {
            pass.setPipeline(frame.pipes[pi])
            let boundVbo: GPUBuffer | null = null
            for (let i = 0; i < frame.visibleCount; i++) {
              const faces = visibleFaces[i]
              if (!faces.glass || visibleOpaqueGlass[i]) continue
              pass.setBindGroup(0, visibleBinds[i], [visibleOffsets[i]])
              if (faces.faces !== boundVbo) {
                pass.setVertexBuffer(0, faces.faces)
                boundVbo = faces.faces
              }
              pass.draw(4, faces.glass, 0, faces.first + faces.count - faces.glass)
              telemetry.directDraws++
            }
          }
        }
      }
    },
    probeSolid(pass, queryBuf, outBuf, depthView) {
      if (!frame.visibleCount || !frame.panes) return
      ensureProbePipelines()
      const { probeBgl2, probeSolidPipe } = pipelines
      if (!probeBgl2 || !probeSolidPipe) return
      const bg2 = device.createBindGroup({
        layout: probeBgl2,
        entries: [
          { binding: 0, resource: { buffer: queryBuf } },
          { binding: 1, resource: { buffer: outBuf } },
          { binding: 2, resource: depthView },
        ],
      })
      pass.setPipeline(probeSolidPipe)
      pass.setBindGroup(1, litFor(frame.panes))
      pass.setBindGroup(2, bg2)
      let boundVbo: GPUBuffer | null = null
      for (let i = 0; i < frame.visibleCount; i++) {
        const faces = visibleFaces[i], solid = visibleOpaqueGlass[i] ? faces.count : faces.count - faces.glass
        if (solid > 0) {
          pass.setBindGroup(0, visibleBinds[i], [visibleOffsets[i]])
          if (faces.faces !== boundVbo) {
            pass.setVertexBuffer(0, faces.faces)
            boundVbo = faces.faces
          }
          pass.draw(4, solid, 0, faces.first)
        }
      }
    },
    probeGlass(pass, queryBuf, outBuf, depthView) {
      if (!frame.visibleCount || !frame.panes || !frame.glass) return
      ensureProbePipelines()
      const { probeBgl2, probeGlassPipe } = pipelines
      if (!probeBgl2 || !probeGlassPipe) return
      const bg2 = device.createBindGroup({
        layout: probeBgl2,
        entries: [
          { binding: 0, resource: { buffer: queryBuf } },
          { binding: 1, resource: { buffer: outBuf } },
          { binding: 2, resource: depthView },
        ],
      })
      pass.setPipeline(probeGlassPipe)
      pass.setBindGroup(1, litFor(frame.panes))
      pass.setBindGroup(2, bg2)
      let boundVbo: GPUBuffer | null = null
      for (let i = 0; i < frame.visibleCount; i++) {
        const faces = visibleFaces[i]
        if (!faces.glass || visibleOpaqueGlass[i]) continue
        pass.setBindGroup(0, visibleBinds[i], [visibleOffsets[i]])
        if (faces.faces !== boundVbo) {
          pass.setVertexBuffer(0, faces.faces)
          boundVbo = faces.faces
        }
        pass.draw(4, faces.glass, 0, faces.first + faces.count - faces.glass)
      }
    },
  }
  return {
    passes,
    clear() {
      litMain = null
      litRefl = null
    },
  }
}
