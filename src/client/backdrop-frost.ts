/**
 * 冰晶雪嶺 backdrop (規劃書 4.1): faceted snow mountains, ice-crystal clusters
 * beside the course and slow aurora ribbons in the sky. Decorative only.
 *
 * Cost: one merged mountain range, one merged crystal field, one draw per
 * aurora ribbon (three) — five draws for the whole set.
 */

import * as THREE from "three"
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js"
import { type BackdropSet, disposeGroup, seeded } from "./backdrop-kit"

function paint(geometry: THREE.BufferGeometry, color: (y: number) => THREE.Color): void {
  const positions = geometry.getAttribute("position")
  const colors = new Float32Array(positions.count * 3)
  for (let index = 0; index < positions.count; index += 1) {
    const c = color(positions.getY(index))
    colors[index * 3] = c.r
    colors[index * 3 + 1] = c.g
    colors[index * 3 + 2] = c.b
  }
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3))
}

function mountainRange(): THREE.Mesh {
  const random = seeded(7)
  const rock = new THREE.Color("#7C9CC4")
  const snow = new THREE.Color("#F4FAFF")
  const parts: THREE.BufferGeometry[] = []
  for (let index = 0; index < 18; index += 1) {
    const side = index % 2 === 0 ? -1 : 1
    const height = 34 + random() * 46
    const radius = 20 + random() * 18
    const cone = new THREE.ConeGeometry(radius, height, 6 + Math.floor(random() * 3), 1)
    cone.rotateY(random() * Math.PI)
    const snowLine = height * (0.1 + random() * 0.15)
    paint(cone, (y) => (y > snowLine ? snow : rock.clone().lerp(snow, 0.35)))
    cone.translate(side * (70 + random() * 70), height / 2 - 6, -40 + index * 14 + random() * 8)
    parts.push(cone.toNonIndexed())
    cone.dispose()
  }
  const merged = mergeGeometries(parts)
  for (const part of parts) part.dispose()
  merged.computeVertexNormals()
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.92,
    flatShading: true,
  })
  return new THREE.Mesh(merged, material)
}

function crystalField(): THREE.Mesh {
  const random = seeded(11)
  const parts: THREE.BufferGeometry[] = []
  for (let cluster = 0; cluster < 16; cluster += 1) {
    const side = cluster % 2 === 0 ? -1 : 1
    const cx = side * (20 + random() * 14)
    const cz = -10 + cluster * 11 + random() * 5
    for (let spike = 0; spike < 4; spike += 1) {
      const height = 3 + random() * 7
      const crystal = new THREE.ConeGeometry(0.7 + random() * 0.8, height, 5, 1)
      crystal.translate(0, height / 2, 0)
      crystal.rotateZ((random() - 0.5) * 0.7)
      crystal.rotateX((random() - 0.5) * 0.5)
      crystal.translate(cx + (random() - 0.5) * 4, -2.5, cz + (random() - 0.5) * 4)
      parts.push(crystal.toNonIndexed())
      crystal.dispose()
    }
  }
  const merged = mergeGeometries(parts)
  for (const part of parts) part.dispose()
  merged.computeVertexNormals()
  const material = new THREE.MeshStandardMaterial({
    color: "#9FE8FF",
    emissive: new THREE.Color("#3FB8FF"),
    emissiveIntensity: 0.35,
    roughness: 0.12,
    metalness: 0.1,
    flatShading: true,
    transparent: true,
    opacity: 0.88,
  })
  return new THREE.Mesh(merged, material)
}

const AURORA_VERTEX = /* glsl */ `
  uniform float time;
  uniform float phase;
  varying vec2 vUv;
  void main() {
    vUv = uv;
    vec3 p = position;
    p.y += sin(p.x * 0.035 + time * 0.35 + phase) * 9.0;
    p.z += sin(p.x * 0.02 + time * 0.22 + phase * 1.7) * 14.0;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  }
`

const AURORA_FRAGMENT = /* glsl */ `
  uniform float time;
  uniform vec3 colorA;
  uniform vec3 colorB;
  varying vec2 vUv;
  void main() {
    // Bright at the lower hem, fading upwards, with drifting vertical rays.
    float hem = smoothstep(0.0, 0.12, vUv.y) * pow(1.0 - vUv.y, 1.6);
    float rays = 0.55 + 0.45 * sin(vUv.x * 90.0 + time * 0.8) * sin(vUv.x * 23.0 - time * 0.3);
    float ends = smoothstep(0.0, 0.15, vUv.x) * smoothstep(1.0, 0.85, vUv.x);
    vec3 color = mix(colorA, colorB, vUv.y * 1.3);
    gl_FragColor = vec4(color, hem * rays * ends * 0.55);
  }
`

function aurora(y: number, z: number, phase: number, colorA: string, colorB: string) {
  const material = new THREE.ShaderMaterial({
    uniforms: {
      time: { value: 0 },
      phase: { value: phase },
      colorA: { value: new THREE.Color(colorA) },
      colorB: { value: new THREE.Color(colorB) },
    },
    vertexShader: AURORA_VERTEX,
    fragmentShader: AURORA_FRAGMENT,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
    fog: false,
  })
  const ribbon = new THREE.Mesh(new THREE.PlaneGeometry(420, 34, 80, 1), material)
  ribbon.position.set(0, y, z)
  ribbon.rotation.y = Math.PI / 2
  ribbon.frustumCulled = false
  return { ribbon, material }
}

export function createFrostBackdrop(): BackdropSet {
  const group = new THREE.Group()
  group.add(mountainRange(), crystalField())
  const ribbons = [
    aurora(78, 0, 0, "#3DFFB0", "#5C8CFF"),
    aurora(92, 0, 2.1, "#5CFFD8", "#C46BFF"),
    aurora(70, 0, 4.4, "#2FE6A0", "#3FA8FF"),
  ]
  ribbons[0]?.ribbon.position.set(-150, 78, 80)
  ribbons[1]?.ribbon.position.set(160, 92, 60)
  ribbons[2]?.ribbon.position.set(-40, 70, 260)
  if (ribbons[2] !== undefined) ribbons[2].ribbon.rotation.y = 0
  for (const { ribbon } of ribbons) group.add(ribbon)
  return {
    group,
    update(timeSec, reducedMotion) {
      const t = reducedMotion ? 0 : timeSec
      for (const { material } of ribbons) {
        const uniform = material.uniforms.time
        if (uniform !== undefined) uniform.value = t
      }
    },
    dispose() {
      disposeGroup(group)
    },
  }
}
