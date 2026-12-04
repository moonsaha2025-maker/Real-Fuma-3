import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { RayTracingMode } from '../types/game';

const RayTracingShaderDef = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    tDepth: { value: null as THREE.Texture | null },
    uHasDepth: { value: 1.0 },
    uProjection: { value: new THREE.Matrix4() },
    uInvProjection: { value: new THREE.Matrix4() },
    uCameraWorld: { value: new THREE.Matrix4() },
    uTexelSize: { value: new THREE.Vector2(1 / 1280, 1 / 720) },
    uSunDirView: { value: new THREE.Vector3(0.4, 0.7, -0.4) },
    uSunColor: { value: new THREE.Color(0xfffde7) },
    uSkyHorizonColor: { value: new THREE.Color(0xbae6fd) },
    uPlayerCarPos: { value: new THREE.Vector3() },
    uSunStrength: { value: 1.0 },
    uNightFactor: { value: 0.0 },
    uWetness: { value: 0.0 },
    uQuality: { value: 1.0 }, // 1.0 = balanced, 2.0 = ultra
    uTime: { value: 0.0 },
  },
  vertexShader: `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: `
    precision highp float;

    uniform sampler2D tDiffuse;
    uniform sampler2D tDepth;
    uniform float uHasDepth;
    uniform mat4 uProjection;
    uniform mat4 uInvProjection;
    uniform mat4 uCameraWorld;
    uniform vec2 uTexelSize;
    uniform vec3 uSunDirView;
    uniform vec3 uSunColor;
    uniform vec3 uSkyHorizonColor;
    uniform vec3 uPlayerCarPos;
    uniform float uSunStrength;
    uniform float uNightFactor;
    uniform float uWetness;
    uniform float uQuality;
    uniform float uTime;

    varying vec2 vUv;

    float interleavedGradientNoise(vec2 pixel) {
      vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
      return fract(magic.z * fract(dot(pixel, magic.xy)));
    }

    vec3 getViewPosition(vec2 uv, float depth) {
      vec4 ndc = vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
      vec4 view = uInvProjection * ndc;
      return view.xyz / max(view.w, 1e-5);
    }

    vec2 projectToUv(vec3 viewPos, out float rayViewZ) {
      vec4 clip = uProjection * vec4(viewPos, 1.0);
      float invW = 1.0 / max(clip.w, 1e-5);
      rayViewZ = viewPos.z;
      return (clip.xy * invW) * 0.5 + 0.5;
    }

    // Edge-preserving 3-tap depth normal reconstruction (zero silhouette rim artifacts)
    vec3 reconstructViewNormal(vec2 uv, float depthC, vec3 posC) {
      float depthL = texture2D(tDepth, clamp(uv - vec2(uTexelSize.x, 0.0), 0.001, 0.999)).r;
      float depthR = texture2D(tDepth, clamp(uv + vec2(uTexelSize.x, 0.0), 0.001, 0.999)).r;
      float depthD = texture2D(tDepth, clamp(uv - vec2(0.0, uTexelSize.y), 0.001, 0.999)).r;
      float depthU = texture2D(tDepth, clamp(uv + vec2(0.0, uTexelSize.y), 0.001, 0.999)).r;

      vec3 dx = abs(depthR - depthC) < abs(depthC - depthL)
        ? getViewPosition(uv + vec2(uTexelSize.x, 0.0), depthR) - posC
        : posC - getViewPosition(uv - vec2(uTexelSize.x, 0.0), depthL);

      vec3 dy = abs(depthU - depthC) < abs(depthC - depthD)
        ? getViewPosition(uv + vec2(0.0, uTexelSize.y), depthU) - posC
        : posC - getViewPosition(uv - vec2(0.0, uTexelSize.y), depthD);

      vec3 n = normalize(cross(dx, dy));
      if (dot(n, posC) > 0.0) n = -n;
      return n;
    }

    void main() {
      vec4 base = texture2D(tDiffuse, vUv);
      if (uHasDepth < 0.5) {
        gl_FragColor = base;
        return;
      }

      float depth = texture2D(tDepth, vUv).r;
      // Early out on sky / horizon far plane
      if (depth >= 0.99985) {
        gl_FragColor = base;
        return;
      }

      vec3 viewPos = getViewPosition(vUv, depth);
      float viewDist = -viewPos.z;
      if (viewDist > 260.0 || viewDist < 0.15) {
        gl_FragColor = base;
        return;
      }

      vec3 viewNormal = reconstructViewNormal(vUv, depth, viewPos);
      vec3 worldPos = (uCameraWorld * vec4(viewPos, 1.0)).xyz;
      vec3 worldNormal = normalize(mat3(uCameraWorld) * viewNormal);

      vec3 viewDir = normalize(viewPos); // camera -> fragment
      float NdotV = max(dot(-viewDir, viewNormal), 0.02);
      float fresnel = pow(1.0 - NdotV, 3.6);

      float noise = interleavedGradientNoise(gl_FragCoord.xy + fract(uTime * 17.0) * 19.0);
      vec3 color = base.rgb;

      // 1. Real-Time Ray-Traced Contact Shadows & Single-Bounce GI Occlusion
      float giDistFade = 1.0 - smoothstep(65.0, 125.0, viewDist);
      if (giDistFade > 0.02) {
        // Directional sun-ray contact shadow for sharp tire/splitter/curb grounding
        float sunVis = 1.0;
        if (uSunStrength > 0.06 && uSunDirView.y > -0.3) {
          int sSteps = uQuality > 1.5 ? 7 : 4;
          vec3 sDir = normalize(uSunDirView);
          float sStepLen = uQuality > 1.5 ? 0.19 : 0.28;
          for (int i = 1; i <= 7; i++) {
            if (i > sSteps) break;
            float dist = (float(i) - 0.35 + noise * 0.45) * sStepLen;
            vec3 samplePos = viewPos + viewNormal * 0.04 + sDir * dist;
            float rayZ;
            vec2 sUv = projectToUv(samplePos, rayZ);
            if (sUv.x > 0.002 && sUv.x < 0.998 && sUv.y > 0.002 && sUv.y < 0.998) {
              float sDepth = texture2D(tDepth, sUv).r;
              if (sDepth < 0.9998) {
                float sceneZ = getViewPosition(sUv, sDepth).z;
                float diff = sceneZ - rayZ;
                if (diff > 0.035 && diff < 0.58) {
                  sunVis = min(sunVis, mix(0.62, 1.0, float(i) / float(sSteps + 1)));
                }
              }
            }
          }
        }

        // Hemisphere multi-ray AO & indirect GI color bounce
        int giRays = uQuality > 1.5 ? 6 : 4;
        float aoAccum = 0.0;
        vec3 bounceAccum = vec3(0.0);
        vec3 tangent = normalize(abs(viewNormal.x) > 0.8 ? cross(viewNormal, vec3(0.0, 1.0, 0.0)) : cross(viewNormal, vec3(1.0, 0.0, 0.0)));
        vec3 bitangent = cross(viewNormal, tangent);

        for (int r = 0; r < 6; r++) {
          if (r >= giRays) break;
          float ang = (float(r) + noise) * (6.2831853 / float(giRays));
          float elev = 0.28 + 0.52 * fract(noise + float(r) * 0.618034);
          vec3 hemiDir = normalize(
            viewNormal * elev +
            (tangent * cos(ang) + bitangent * sin(ang)) * sqrt(max(0.01, 1.0 - elev * elev))
          );
          float rayLen = (0.55 + 0.95 * fract(float(r) * 0.381966 + noise)) * (uQuality > 1.5 ? 1.15 : 0.95);
          vec3 sPos = viewPos + viewNormal * 0.05 + hemiDir * rayLen;
          float rZ;
          vec2 sUv = projectToUv(sPos, rZ);
          if (sUv.x > 0.002 && sUv.x < 0.998 && sUv.y > 0.002 && sUv.y < 0.998) {
            float sDepth = texture2D(tDepth, sUv).r;
            if (sDepth < 0.9998) {
              float sceneZ = getViewPosition(sUv, sDepth).z;
              float delta = sceneZ - rZ;
              if (delta > 0.04 && delta < 2.2) {
                float w = (1.0 - smoothstep(0.4, 2.2, delta));
                aoAccum += w;
                vec3 neighborCol = texture2D(tDiffuse, sUv).rgb;
                float luma = dot(neighborCol, vec3(0.299, 0.587, 0.114));
                bounceAccum += neighborCol * smoothstep(0.32, 1.6, luma) * w;
              }
            }
          }
        }
        float aoFactor = 1.0 - clamp((aoAccum / float(giRays)) * 0.52, 0.0, 0.48);
        float shadowFactor = mix(1.0, sunVis, uSunStrength * 0.55);
        color *= mix(1.0, aoFactor * shadowFactor, giDistFade);
        vec3 giBounce = (bounceAccum / float(giRays)) * (0.24 + uQuality * 0.06) * giDistFade;
        color += giBounce;
      }

      // 2. Real-Time Ray-Marched Screen-Space Reflections (Road, Ocean Water, Glass & Car Paint)
      float distToCar = length(worldPos - uPlayerCarPos);
      bool onVehicle = distToCar < 3.45;
      float flatUpMask = smoothstep(0.66, 0.94, worldNormal.y);
      float waterMask = flatUpMask * (1.0 - smoothstep(-1.15, -0.55, worldPos.y));
      float roadDryMask = flatUpMask * (0.12 + 0.18 * fresnel);
      float roadWetMask = flatUpMask * uWetness * (0.28 + 0.36 * fresnel);
      float carGlossMask = onVehicle ? (0.14 + 0.38 * fresnel) : 0.0;
      float grazingWorldMask = fresnel * 0.14 * (uQuality > 1.5 ? 1.15 : 0.85);

      float reflectivity = max(
        max(roadDryMask + roadWetMask, waterMask * (0.48 + 0.38 * fresnel)),
        max(carGlossMask, grazingWorldMask)
      );
      float reflDistFade = 1.0 - smoothstep(110.0, 230.0, viewDist);
      reflectivity *= reflDistFade * (0.85 + 0.18 * (uQuality - 1.0));

      vec3 reflDir = normalize(reflect(viewDir, viewNormal));
      if (reflectivity > 0.03 && reflDir.z < 0.25) {
        int maxSteps = uQuality > 1.5 ? 28 : 16;
        float baseStep = uQuality > 1.5 ? 0.52 : 0.82;
        vec3 rayPos = viewPos + viewNormal * (0.045 + 0.002 * viewDist);
        vec3 prevRayPos = rayPos;

        bool hit = false;
        vec2 hitUv = vec2(0.0);
        float hitWeight = 0.0;

        for (int i = 1; i <= 28; i++) {
          if (i > maxSteps) break;
          float stepGrowth = baseStep * (1.0 + float(i) * (uQuality > 1.5 ? 0.14 : 0.22));
          prevRayPos = rayPos;
          rayPos += reflDir * stepGrowth * (i == 1 ? (0.65 + noise * 0.55) : 1.0);

          if (rayPos.z > -0.15) break;

          float rayZ;
          vec2 rUv = projectToUv(rayPos, rayZ);
          if (rUv.x < 0.002 || rUv.x > 0.998 || rUv.y < 0.002 || rUv.y > 0.998) {
            break;
          }

          float sDepth = texture2D(tDepth, rUv).r;
          if (sDepth < 0.9998) {
            float sceneZ = getViewPosition(rUv, sDepth).z;
            float depthDiff = sceneZ - rayZ;
            float thickness = max(0.38, stepGrowth * 1.45);
            if (depthDiff > 0.015 && depthDiff < thickness) {
              // Binary search refinement for razor-sharp contact reflections
              vec3 lo = prevRayPos;
              vec3 hi = rayPos;
              int refineCount = uQuality > 1.5 ? 4 : 2;
              for (int b = 0; b < 4; b++) {
                if (b >= refineCount) break;
                vec3 mid = 0.5 * (lo + hi);
                float mZ;
                vec2 mUv = projectToUv(mid, mZ);
                if (mUv.x > 0.002 && mUv.x < 0.998 && mUv.y > 0.002 && mUv.y < 0.998) {
                  float mDepth = texture2D(tDepth, mUv).r;
                  float mSceneZ = getViewPosition(mUv, mDepth).z;
                  if (mSceneZ - mZ > 0.01) {
                    hi = mid;
                    hitUv = mUv;
                  } else {
                    lo = mid;
                  }
                }
              }
              if (hitUv.x <= 0.0 && hitUv.y <= 0.0) hitUv = rUv;
              hit = true;
              hitWeight = 1.0 - float(i) / float(maxSteps + 1);
              break;
            }
          }
        }

        if (hit) {
          vec2 edge = smoothstep(0.0, 0.11, hitUv) * (1.0 - smoothstep(0.89, 1.0, hitUv));
          float edgeMask = edge.x * edge.y;
          vec3 reflCol = texture2D(tDiffuse, hitUv).rgb;
          // Crisp highlight preservation on headlights, brake lights, streetlamps & sun glints
          float reflLum = dot(reflCol, vec3(0.299, 0.587, 0.114));
          reflCol *= 1.0 + smoothstep(0.75, 2.5, reflLum) * (0.28 + uNightFactor * 0.35);
          float blend = clamp(reflectivity * edgeMask * (0.45 + 0.55 * hitWeight), 0.0, 0.78);
          color = mix(color, reflCol, blend);
        } else if (uWetness > 0.05 || waterMask > 0.1 || onVehicle) {
          // Ray missed scene geometry -> sample sky/horizon bounce at Fresnel grazing angle
          vec3 skyRefl = mix(uSkyHorizonColor * 0.85, uSunColor * 0.65, clamp(reflDir.y * 0.5 + 0.5, 0.0, 1.0));
          float skyMask = clamp(reflectivity * fresnel * 0.35, 0.0, 0.24);
          color = mix(color, skyRefl, skyMask);
        }
      }

      gl_FragColor = vec4(color, base.a);
    }
  `,
};

export class RayTracingPass extends Pass {
  private fsQuad: FullScreenQuad;
  public material: THREE.ShaderMaterial;

  constructor() {
    super();
    this.material = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.clone(RayTracingShaderDef.uniforms),
      vertexShader: RayTracingShaderDef.vertexShader,
      fragmentShader: RayTracingShaderDef.fragmentShader,
      depthTest: false,
      depthWrite: false,
    });
    this.fsQuad = new FullScreenQuad(this.material);
    this.needsSwap = true;
  }

  public setQuality(mode: RayTracingMode): void {
    this.material.uniforms.uQuality.value = mode === 'ultra' ? 2.0 : 1.0;
    this.enabled = mode !== 'off';
  }

  public updateUniforms(params: {
    camera: THREE.Camera;
    sunDirWorld: THREE.Vector3;
    sunColor: THREE.Color;
    skyHorizonColor: THREE.Color;
    playerCarPos: THREE.Vector3;
    sunStrength: number;
    nightFactor: number;
    wetness: number;
    elapsedTime: number;
  }): void {
    const u = this.material.uniforms;
    (u.uProjection.value as THREE.Matrix4).copy(params.camera.projectionMatrix);
    (u.uInvProjection.value as THREE.Matrix4).copy(params.camera.projectionMatrixInverse);
    (u.uCameraWorld.value as THREE.Matrix4).copy(params.camera.matrixWorld);

    // Transform world sun direction into view space using normalMatrix / inverse camera matrix
    _tmpDir.copy(params.sunDirWorld).transformDirection(params.camera.matrixWorldInverse).normalize();
    (u.uSunDirView.value as THREE.Vector3).copy(_tmpDir);

    (u.uSunColor.value as THREE.Color).copy(params.sunColor);
    (u.uSkyHorizonColor.value as THREE.Color).copy(params.skyHorizonColor);
    (u.uPlayerCarPos.value as THREE.Vector3).copy(params.playerCarPos);
    u.uSunStrength.value = params.sunStrength;
    u.uNightFactor.value = params.nightFactor;
    u.uWetness.value = params.wetness;
    u.uTime.value = params.elapsedTime;
  }

  public override setSize(width: number, height: number): void {
    (this.material.uniforms.uTexelSize.value as THREE.Vector2).set(
      1 / Math.max(1, width),
      1 / Math.max(1, height),
    );
  }

  public override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    const u = this.material.uniforms;
    u.tDiffuse.value = readBuffer.texture;
    u.tDepth.value = readBuffer.depthTexture ?? null;
    u.uHasDepth.value = readBuffer.depthTexture ? 1.0 : 0.0;

    if (this.renderToScreen) {
      renderer.setRenderTarget(null);
      this.fsQuad.render(renderer);
    } else {
      renderer.setRenderTarget(writeBuffer);
      if (this.clear) renderer.clear();
      this.fsQuad.render(renderer);
    }
  }

  public override dispose(): void {
    this.material.dispose();
    this.fsQuad.dispose();
  }
}

const _tmpDir = new THREE.Vector3();

export class RealtimeReflectionProbe {
  private renderer: THREE.WebGLRenderer;
  private pmremGenerator: THREE.PMREMGenerator;
  private cubeRT: THREE.WebGLCubeRenderTarget | null = null;
  private cubeCamera: THREE.CubeCamera | null = null;
  private pmremRT: THREE.WebGLRenderTarget | null = null;
  private mode: RayTracingMode = 'off';
  private frameCount = 0;

  constructor(renderer: THREE.WebGLRenderer, pmremGenerator: THREE.PMREMGenerator) {
    this.renderer = renderer;
    this.pmremGenerator = pmremGenerator;
  }

  public setMode(mode: RayTracingMode, isSoftwareGl: boolean): void {
    const effectiveMode: RayTracingMode = isSoftwareGl ? 'off' : mode;
    if (effectiveMode === this.mode) return;
    this.mode = effectiveMode;
    this.disposeTargets();

    if (effectiveMode === 'off') return;

    const res = effectiveMode === 'ultra' ? 192 : 128;
    this.cubeRT = new THREE.WebGLCubeRenderTarget(res, {
      generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter,
      type: THREE.HalfFloatType,
    });
    this.cubeCamera = new THREE.CubeCamera(0.85, 620, this.cubeRT);
    this.frameCount = 0;
  }

  public getEnvironmentTexture(): THREE.Texture | null {
    return this.pmremRT ? this.pmremRT.texture : null;
  }

  public update(params: {
    position: THREE.Vector3;
    scene: THREE.Scene;
    fallbackSkyEnv: THREE.Texture | null;
    sunLight: THREE.DirectionalLight;
    hideObjects: THREE.Object3D[];
    force?: boolean;
  }): THREE.Texture | null {
    if (this.mode === 'off' || !this.cubeRT || !this.cubeCamera) {
      return null;
    }

    const interval = this.mode === 'ultra' ? 2 : 4;
    const shouldCapture =
      params.force || !this.pmremRT || this.frameCount % interval === 0;
    this.frameCount += 1;

    if (!shouldCapture) {
      return this.pmremRT?.texture ?? null;
    }

    const visBackup: boolean[] = [];
    for (let i = 0; i < params.hideObjects.length; i++) {
      const obj = params.hideObjects[i];
      visBackup.push(obj.visible);
      obj.visible = false;
    }

    const prevShadow = params.sunLight.castShadow;
    const prevEnv = params.scene.environment;
    params.sunLight.castShadow = false;
    params.scene.environment = params.fallbackSkyEnv;

    this.cubeCamera.position.set(
      params.position.x,
      params.position.y + 0.78,
      params.position.z,
    );
    this.cubeCamera.update(this.renderer, params.scene);

    params.sunLight.castShadow = prevShadow;
    params.scene.environment = prevEnv;
    for (let i = 0; i < params.hideObjects.length; i++) {
      params.hideObjects[i].visible = visBackup[i];
    }

    const nextPmrem = this.pmremGenerator.fromCubemap(this.cubeRT.texture);
    if (this.pmremRT) {
      this.pmremRT.dispose();
    }
    this.pmremRT = nextPmrem;
    return this.pmremRT.texture;
  }

  private disposeTargets(): void {
    this.cubeRT?.dispose();
    this.cubeRT = null;
    this.cubeCamera = null;
    this.pmremRT?.dispose();
    this.pmremRT = null;
  }

  public dispose(): void {
    this.disposeTargets();
  }
}
