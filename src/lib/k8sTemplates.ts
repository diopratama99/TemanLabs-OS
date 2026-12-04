// Quick deploy: a Deployment and its Service from a name, an image and a port.
export function quickDeployYaml(o: { name: string; image: string; replicas: number; port: number; nodePort?: number; namespace: string }) {
  const svcType = o.nodePort ? 'NodePort' : 'ClusterIP'
  return `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${o.name}
  namespace: ${o.namespace}
  labels: { app: ${o.name} }
spec:
  replicas: ${o.replicas}
  selector:
    matchLabels: { app: ${o.name} }
  template:
    metadata:
      labels: { app: ${o.name} }
    spec:
      containers:
        - name: ${o.name}
          image: ${o.image}
          ports: [{ containerPort: ${o.port} }]
          resources:
            requests: { cpu: 10m, memory: 16Mi }
            limits: { cpu: 500m, memory: 256Mi }
---
apiVersion: v1
kind: Service
metadata:
  name: ${o.name}
  namespace: ${o.namespace}
spec:
  type: ${svcType}
  selector: { app: ${o.name} }
  ports:
    - { port: ${o.port}, targetPort: ${o.port}${o.nodePort ? `, nodePort: ${o.nodePort}` : ''} }
`
}
