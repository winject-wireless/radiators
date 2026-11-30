# Passive lumped components (schema v2)

Add → Lumped components → Resistor, Inductor, Capacitor or RLC network creates a box plus its own native CSXCAD lumped property. The object inspector exposes the material's values. A duplicate or array sharing that material also shares the values; create a separate material to tune it independently.

Example material and geometry (within the existing arrays):

```json
{
  "materials": [
    {"name":"loading-coil","type":"lumped_rlc","direction":"z","topology":"series","inductance_h":1e-8,"caps":true}
  ],
  "geometry": [
    {"name":"loading-coil","shape":"box","material":"loading-coil","start":[-1,-1,20],"stop":[1,1,22]}
  ]
}
```

Use positive SI values (ohms, henries, farads); omit unused terms instead of setting zero. The editor supports engineering units including nH and pF and parameter expressions. Direction is the world X/Y/Z axis between terminals. Topology selects series or parallel RLC. Caps add PEC terminal plates; disable when not appropriate. A box may be a sheet or line if its active axis has nonzero length. The native solver only accepts axis-aligned box primitives; translate freely and change axis/coordinates instead of rotating.

Place the end faces in contact with the intended conductors; do not bridge the component with continuous PEC or overlap an excited port. Refine the component region using its per-object mesh settings. A collapsed terminal separation on the final grid is rejected. Contact is not automatically guaranteed. Check S11/impedance convergence on successively finer meshes. Ideal lumped values do not include package parasitics unless explicitly modeled; the surrounding 3D geometry also contributes parasitics.

Both browser XML and native Python use the same CSXCAD LumpedElement property. It is passive and not an additional port. Resistance makes the model lossy; pure L/C remain lossless.
