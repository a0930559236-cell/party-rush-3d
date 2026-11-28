/**
 * 霓虹夜城 backdrop (規劃書 4.1): a skyline of dark towers with lit windows and
 * glowing roof edges, sweeping searchlights, neon signs and stars.
 *
 * The glow is emissive colour plus additive beams — no full-screen bloom pass,
 * which integrated graphics cannot afford (規劃書 4.1). Cost: towers and roof
 * edges are two instanced draws, stars one, signs one each, beams one each.
 */

import * as THREE from "three"
import { type BackdropSet, disposeGroup, seeded } from "./backdrop-kit"

const NEON = ["#FF3FB4", "#2FE8FF", "#FFE14D", "#9B6BFF"] as const

/** A window grid: most windows dark, some lit warm or cool. */
function windowTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas")
  canvas.width = 64
  canvas.height = 128
  const context = canvas.getContext("2d")
  if (context !== null) {
    context.fillStyle = "#000000"
    context.fillRect(0, 0, canvas.width, canvas.height)
    const random = seeded(23)
    for (let row = 0; row < 16; row += 1) {
      for (let column = 0; column < 8; column += 1) {
        const roll = random()
        if (roll > 0.26) continue
        context.fillStyle = roll < 0.12 ? "#7FE8FF" : roll < 0.2 ? "#FF9AE0" : "#FFD98A"
        context.fillRect(column * 8 + 2, row * 8 + 2, 4, 5)
      }
    }
  }
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  texture.wrapS = THREE.RepeatWrapping
  texture.wrapT = THREE.RepeatWrapping
  texture.magFilter = THREE.NearestFilter
  return texture
}

function skyline(): { towers: THREE.InstancedMesh; edges: THREE.InstancedMesh } {
  const random = seeded(5)
  const count = 44
  const windows = windowTexture()
  windows.repeat.set(2, 3)
  const towers = new THREE.InstancedMesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial({
      color: "#160F38",
      roughness: 0.7,
      emissive: new THREE.Color("#FFFFFF"),
      emissiveMap: windows,
      emissiveIntensity: 0.55,
    }),
    count,
  )
  const edges = new THREE.InstancedMesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshBasicMaterial({ color: "#FFFFFF", toneMapped: false }),
    count * 2,
  )
  const matrix = new THREE.Matrix4()
  const color = new THREE.Color()
  for (let index = 0; index < count; index += 1) {
    const side = index % 2 === 0 ? -1 : 1
    const width = 8 + random() * 10
    const depth = 8 + random() * 10
    const height = 18 + random() * 58
    const x = side * (48 + random() * 62)
    const z = -60 + index * 7.2 + random() * 5
    matrix.makeScale(width, height, depth).setPosition(x, height / 2 - 12, z)
    towers.setMatrixAt(index, matrix)
    const neon = NEON[index % NEON.length] ?? "#FF3FB4"
    color.set(neon)
    // Roof rim: two glowing bars along the top edges facing the course.
    const top = height - 12
    matrix.makeScale(0.35, 0.35, depth).setPosition(x - (side * width) / 2, top, z)
    edges.setMatrixAt(index * 2, matrix)
    edges.setColorAt(index * 2, color)
    matrix.makeScale(width, 0.35, 0.35).setPosition(x, top, z - depth / 2)
    edges.setMatrixAt(index * 2 + 1, matrix)
    edges.setColorAt(index * 2 + 1, color)
  }
  towers.instanceMatrix.needsUpdate = true
  edges.instanceMatrix.needsUpdate = true
  if (edges.instanceColor !== null) edges.instanceColor.needsUpdate = true
  return { towers, edges }
}

const BEAM_VERTEX = /* glsl */ `
  varying float vAlong;
  void main() {
    vAlong = uv.y;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`
const BEAM_FRAGMENT = /* glsl */ `
  uniform vec3 color;
  varying float vAlong;
  void main() {
    // Strong at the lamp, fading out along the beam.
    gl_FragColor = vec4(color, pow(vAlong, 2.2) * 0.32);
  }
`

type Beam = { readonly pivot: THREE.Object3D; readonly speed: number; readonly offset: number }

function searchlight(x: number, z: number, color: string, speed: number, offset: number): Beam {
  const pivot = new THREE.Group()
  pivot.position.set(x, -4, z)
  const cone = new THREE.ConeGeometry(7, 130, 20, 1, true)
  // Apex at the lamp, opening upwards.
  cone.rotateX(Math.PI)
  cone.translate(0, 65, 0)
  const beam = new THREE.Mesh(
    cone,
    new THREE.ShaderMaterial({
      uniforms: { color: { value: new THREE.Color(color) } },
      vertexShader: BEAM_VERTEX,
      fragmentShader: BEAM_FRAGMENT,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
      fog: false,
    }),
  )
  beam.frustumCulled = false
  pivot.add(beam)
  return { pivot, speed, offset }
}

function signTexture(text: string, color: string): THREE.CanvasTexture {
  const canvas = document.createElement("canvas")
  canvas.width = 512
  canvas.height = 192
  const draw = (): void => {
    const context = canvas.getContext("2d")
    if (context === null) return
    context.clearRect(0, 0, canvas.width, canvas.height)
    context.fillStyle = "rgba(10, 6, 30, 0.85)"
    context.beginPath()
    context.roundRect(8, 8, canvas.width - 16, canvas.height - 16, 36)
    context.fill()
    context.lineWidth = 10
    context.strokeStyle = color
    context.shadowColor = color
    context.shadowBlur = 24
    context.stroke()
    context.fillStyle = "#FFFFFF"
    context.font = 'bold 104px "Party Rush Latin", system-ui, sans-serif'
    context.textAlign = "center"
    context.textBaseline = "middle"
    context.fillText(text, canvas.width / 2, canvas.height / 2 + 6)
  }
  draw()
  const texture = new THREE.CanvasTexture(canvas)
  texture.colorSpace = THREE.SRGBColorSpace
  // The bundled font may still be loading: redraw once it is ready.
  void document.fonts?.ready.then(() => {
    draw()
    texture.needsUpdate = true
  })
  return texture
}

function sign(text: string, color: string, x: number, y: number, z: number): THREE.Mesh {
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(16, 6),
    new THREE.MeshBasicMaterial({
      map: signTexture(text, color),
      transparent: true,
      toneMapped: false,
      side: THREE.DoubleSide,
    }),
  )
  mesh.position.set(x, y, z)
  mesh.rotation.y = x < 0 ? Math.PI / 2 - 0.35 : -Math.PI / 2 + 0.35
  return mesh
}

function stars(): THREE.Points {
  const random = seeded(31)
  const count = 360
  const positions = new Float32Array(count * 3)
  for (let index = 0; index < count; index += 1) {
    // Upper half of a big dome around the course.
    const theta = random() * Math.PI * 2
    const phi = Math.acos(0.15 + random() * 0.85)
    const radius = 280
    positions[index * 3] = Math.sin(phi) * Math.cos(theta) * radius
    positions[index * 3 + 1] = Math.cos(phi) * radius
    positions[index * 3 + 2] = Math.sin(phi) * Math.sin(theta) * radius + 70
  }
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3))
  const points = new THREE.Points(
    geometry,
    new THREE.PointsMaterial({
      color: "#FFFFFF",
      size: 1.6,
      sizeAttenuation: false,
      fog: false,
      toneMapped: false,
      transparent: true,
      opacity: 0.85,
    }),
  )
  points.frustumCulled = false
  return points
}

export function createNeonBackdrop(): BackdropSet {
  const group = new THREE.Group()
  const { towers, edges } = skyline()
  group.add(towers, edges, stars())
  const beams = [
    searchlight(-40, 20, "#7FE8FF", 0.5, 0),
    searchlight(44, 60, "#FF7AD9", 0.42, 1.7),
    searchlight(-46, 110, "#FFE14D", 0.55, 3.1),
    searchlight(40, 160, "#9B8CFF", 0.47, 4.4),
  ]
  for (const beam of beams) group.add(beam.pivot)
  group.add(
    sign("PARTY", NEON[0], -34, 16, 30),
    sign("RUSH", NEON[1], 34, 18, 64),
    sign("GO!", NEON[2], -34, 20, 100),
    sign("NEON", NEON[3], 34, 22, 138),
  )
  return {
    group,
    update(timeSec, reducedMotion) {
      const t = reducedMotion ? 0 : timeSec
      for (const beam of beams) {
        beam.pivot.rotation.z = Math.sin(t * beam.speed + beam.offset) * 0.45
        beam.pivot.rotation.x = Math.cos(t * beam.speed * 0.7 + beam.offset) * 0.3
      }
    },
    dispose() {
      disposeGroup(group)
    },
  }
}
