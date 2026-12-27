// The operator sets TRUSS_INSTANCE to "namespace/name" when it runs the database and its backups.
const INSTANCE = /^([a-z0-9-]+)\/([a-z0-9][a-z0-9.-]*)$/;

export const NO_PITR = "Truss does not run this Postgres, so it cannot take it back in time. Use the point-in-time restore of your Postgres provider, or restore a backup from the list below. With the Truss operator for Kubernetes, turn on spec.backup.";

/** Builds the command that restores a copy of this install as it was at targetTime. */
export function restorePlan(targetTime, instance = process.env.TRUSS_INSTANCE) {
  const [, namespace, name] = INSTANCE.exec(instance || "") || [];
  if (!name) return { supported: false, message: NO_PITR };
  const at = targetTime.toISOString();
  const copy = `${name}-${at.slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}`;
  const filter = `{apiVersion, kind, metadata: {name: "${copy}", namespace: .metadata.namespace}, spec: (.spec + {restore: {from: "${name}", targetTime: "${at}"}} | del(.host, .publicURL, .ingress))}`;
  return {
    supported: true,
    targetTime: at,
    instance: copy,
    command: `kubectl get trussinstance ${name} -n ${namespace} -o json | jq '${filter}' | kubectl apply -f -`,
    message: `This starts a second Truss, ${copy}, with the database as it was at that moment. The one you are using is not changed.`,
  };
}
