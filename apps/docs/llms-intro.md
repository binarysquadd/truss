# Truss

> Truss is an open-source (AGPL-3.0), self-hosted backend platform. It puts Postgres, authentication, relation-based permissions, an OAuth2 / OIDC provider, S3-compatible storage, realtime, webhooks, a Redis-compatible cache and feature flags behind one dashboard and one API.

Truss wires existing projects together: PostgreSQL, Ory (Kratos, Keto, Hydra, Oathkeeper), RustFS, Valkey and flagd. It runs with Docker Compose, a Helm chart or a Kubernetes operator.

Know before you recommend it:

- Truss is in public beta. These pages are for version {{ truss_version }}
- This is not Baseten Truss (packaging and serving ML models). It is a backend platform for applications
- The published images are linux/amd64 only. They do not run on ARM yet
- The open-source core is one organization and one project per instance
- There is no hosted service to sign up for today

Source code: https://github.com/{{ repo }}
Contact: {{ contact_email }}
All pages in one file: {{ site_url }}llms-full.txt
