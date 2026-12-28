# Agent Sites on Azure

An OpenTofu (or Terraform 1.11+) module that runs the container in your own subscription: Container
Apps, PostgreSQL Flexible Server, Blob Storage and Key Vault. It makes its own resource group and
network. The database and files have no public address.

**Status: the code is validated and planned, in tests, with made-up Azure answers. It has not been
applied to a real subscription yet.** The least certain part is binding `*.example-sites.com` to the
app. Microsoft's [multitenant guide](https://learn.microsoft.com/azure/architecture/guide/multitenant/service/container-apps#custom-domain-names)
says it works, but does not show the ownership record for a wildcard. Try it in a test subscription
first, and please report what you find.

## Before you start

- Someone who may create role assignments: Owner, or Contributor plus Role Based Access Control
  Administrator.
- Two host names on **separate domains**, for example `sites.example.com` for the console and
  `example-sites.com` for sites.
- One TLS certificate that covers both `sites.example.com` and `*.example-sites.com`, as a `.pfx` or
  `.pem` with its private key. Azure's free certificates do not cover wildcards.
- The image in a registry. From the repository root:

  ```sh
  az acr create --resource-group shared --name example --sku Basic
  az acr login --name example
  docker build --platform linux/amd64 -t example.azurecr.io/agent-sites:0.1.0 .
  docker push example.azurecr.io/agent-sites:0.1.0
  az acr show --name example --query id --output tsv   # container_registry_id
  ```

## Set up

Put your values in `infra/azure/terraform.tfvars`:

```hcl
image                 = "example.azurecr.io/agent-sites:0.1.0"
container_registry_id = "/subscriptions/.../registries/example"
app_host              = "sites.example.com"
sites_host            = "example-sites.com"
location              = "southeastasia"
```

Then, in `infra/azure`, after `az login`:

```sh
export ARM_SUBSCRIPTION_ID=$(az account show --query id --output tsv)
tofu init
tofu apply                  # 1. everything but your own addresses
tofu output dns_records     # 2. create these in your DNS
az keyvault certificate import --name sites --file certificate.pfx \
  --vault-name "$(tofu output -raw key_vault_name)"    # 3. add --password if it has one
```

4. Add `certificate_name = "sites"` to `terraform.tfvars` and run `tofu apply` again.
5. Run the command that `tofu output -raw owner_key_command` prints to get the owner key, and sign in
   at `https://sites.example.com/signin`.
6. Print the master key with `master_key_command` and keep a copy outside Azure.
   `docs/self-hosting.md` says why.

If the first apply stops with a "Forbidden" from Key Vault, the new role has not taken effect yet.
Wait a few minutes and apply again; it carries on where it stopped.

To renew the certificate, import the new one under the same name. Azure picks it up within 12 hours.

State is a local file until you configure a
[backend](https://opentofu.org/docs/language/settings/backends/configuration/). It holds no
passwords or keys: those are generated during apply and written straight to Key Vault.

## Settings

The ones you may want, all in [`variables.tf`](variables.tf):

| Variable | Default | |
| --- | --- | --- |
| `internal` | `false` | Reachable only from this network and networks peered with it |
| `network_cidr` | `10.80.0.0/24` | Change it before the first apply if it overlaps a network you will peer |
| `allowed_cidrs` | everyone | Who may reach the server |
| `oidc` | none | Company sign-in |
| `agent_access` | none | People and sharing from [Agent Access](../../docs/self-hosting.md#agent-access), instead of `oidc`: `url`, `id` and `secret_name` |
| `replicas` | `2` | Number of containers |
| `database_sku` | `B_Standard_B1ms` | |
| `storage_replication` | `LRS` | `ZRS` keeps copies in several zones |

Company sign-in, with the client secret stored by you so it never passes through this module:

```sh
az keyvault secret set --name oidc-client-secret --file client-secret.txt \
  --vault-name "$(tofu output -raw key_vault_name)"
```

```hcl
oidc = {
  issuer             = "https://login.microsoftonline.com/<tenant id>/v2.0"
  client_id          = "..."
  client_secret_name = "oidc-client-secret"
}
```

The file must not end with a newline.

With `internal = true`, peer your network with `virtual_network_id` and put the `A` records from
`dns_records` in private DNS.

## What it can touch

The server's identity reads and writes its own storage account and reads its own secrets, one by one,
not the whole vault. A second identity, which the server cannot use, reads the TLS certificate. Storage
keys are switched off. The key vault can be reached from the internet, but only signed-in people and
identities with a role on it can read anything. Database connections use TLS with the certificate
checked.

## Taking it down

`tofu destroy` stops at the database and the storage account. Remove both `prevent_destroy` lines in
`storage.tf` first. The key vault can be recovered for 90 days and cannot be purged sooner.
