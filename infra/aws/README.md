# Agent Sites on AWS

An OpenTofu (or Terraform 1.11+) module that runs the container in your own account: ECS on Fargate
behind a load balancer, RDS for PostgreSQL, and a private S3 bucket.

**Status: the code is validated and planned, in tests, with made-up AWS answers. It has not been
applied to a real account yet.** Try it in a test account first, and please report what you find.

## Before you start

- A VPC with two public subnets and two private ones that reach the internet through a NAT gateway,
  each pair in different zones. For a trial in the default VPC, pass the same subnets twice and set
  `assign_public_ip = true`.
- Two host names on **separate domains**, for example `sites.example.com` for the console and
  `example-sites.com` for sites.
- The image in a registry that AWS can pull from. From the repository root:

  ```sh
  aws ecr create-repository --repository-name agent-sites
  registry=123456789012.dkr.ecr.eu-west-1.amazonaws.com
  aws ecr get-login-password | docker login --username AWS --password-stdin "$registry"
  docker build --platform linux/amd64 -t "$registry/agent-sites:0.1.0" .
  docker push "$registry/agent-sites:0.1.0"
  ```

## Set up

Put your values in `infra/aws/terraform.tfvars`:

```hcl
image                    = "123456789012.dkr.ecr.eu-west-1.amazonaws.com/agent-sites:0.1.0"
app_host                 = "sites.example.com"
sites_host               = "example-sites.com"
vpc_id                   = "vpc-0123"
load_balancer_subnet_ids = ["subnet-0aaa", "subnet-0bbb"]
private_subnet_ids       = ["subnet-0ccc", "subnet-0ddd"]
```

Then, in `infra/aws`, with `AWS_REGION` and your usual AWS sign-in set:

```sh
tofu init
tofu apply -target=aws_acm_certificate.this   # 1. ask for the certificate
tofu output certificate_dns_records           # 2. create these in your DNS
tofu apply                                    # 3. everything else; waits for the certificate
tofu output dns_records                       # 4. create these too
tofu output -raw owner_key_command            # 5. prints a command; run it to get the owner key
```

Open `https://sites.example.com/signin` and sign in with the owner key. Then print the master key with
`master_key_command` and keep a copy outside AWS. `docs/self-hosting.md` says why.

If the console's address is the top of a domain (`example.com`), most DNS services cannot hold the
CNAME. Use an alias record, or a subdomain.

State is a local file until you configure a
[backend](https://opentofu.org/docs/language/settings/backends/configuration/). It holds no
passwords or keys: those are generated during apply and written straight to Secrets Manager.

## Settings

The six above are required. The ones you may want, all in [`variables.tf`](variables.tf):

| Variable | Default | |
| --- | --- | --- |
| `internal` | `false` | Load balancer on the private network only |
| `allowed_cidrs` | everyone | Who may reach the load balancer |
| `oidc` | none | Company sign-in |
| `agent_access` | none | People and sharing from [Agent Access](../../docs/self-hosting.md#agent-access), instead of `oidc`: `url`, `id` and `secret_arn` |
| `kms_key_arn` | keys managed by AWS | Your own key for the bucket, database, secrets and logs |
| `tasks` | `2` | Number of containers |
| `database_instance_class` | `db.t4g.small` | |
| `database_multi_az` | `false` | Standby database in a second zone |
| `cpu_architecture` | `X86_64` | `ARM64` if you built the image for it |

Company sign-in, with the client secret stored by you so it never passes through this module:

```sh
aws secretsmanager create-secret --name agent-sites-oidc --secret-string file://client-secret.txt
```

```hcl
oidc = {
  issuer            = "https://login.example.com"
  client_id         = "..."
  client_secret_arn = "arn:aws:secretsmanager:..."
  allowed_domains   = ["example.com"]
}
```

The file must not end with a newline. If that secret uses a KMS key of yours, it must be `kms_key_arn`.

`kms_key_arn` needs a key policy that lets CloudWatch Logs in your region use it, as
[AWS describes](https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/encrypt-log-data-kms.html).
Set it before the first apply: changing it later replaces the database.

With `internal = true` the certificate is still checked through public DNS, so `app_host` and
`sites_host` must be real domains. The `dns_records` can live in private DNS.

## What it can touch

The server's role reads, writes and deletes objects in its own bucket and nothing else. It cannot
remove deleted objects for good. A second role, used only to start containers, reads the server's own
secrets, pulls images and writes its log group. Database connections use TLS with the certificate
checked.

## Taking it down

The database refuses deletion until you set `deletion_protection = false` in `storage.tf` and apply,
and then leaves a final snapshot. The bucket must be emptied by hand, old versions too. Secrets can
be recovered for 30 days.
