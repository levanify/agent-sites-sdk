# Runs without an Azure subscription: every Azure answer is made up, so this checks what the module
# asks for, not that Azure accepts it.
mock_provider "azurerm" {
  mock_data "azurerm_client_config" {
    defaults = {
      tenant_id = "00000000-0000-0000-0000-000000000001"
      object_id = "00000000-0000-0000-0000-000000000002"
    }
  }

  mock_resource "azurerm_resource_group" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/agent-sites" }
  }

  mock_resource "azurerm_virtual_network" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/agent-sites/providers/Microsoft.Network/virtualNetworks/agent-sites" }
  }

  mock_resource "azurerm_subnet" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/agent-sites/providers/Microsoft.Network/virtualNetworks/agent-sites/subnets/one" }
  }

  mock_resource "azurerm_private_dns_zone" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/agent-sites/providers/Microsoft.Network/privateDnsZones/example.com" }
  }

  mock_resource "azurerm_log_analytics_workspace" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/agent-sites/providers/Microsoft.OperationalInsights/workspaces/agent-sites" }
  }

  mock_resource "azurerm_key_vault" {
    defaults = {
      id        = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/agent-sites/providers/Microsoft.KeyVault/vaults/agent-sites-abc123"
      vault_uri = "https://agent-sites-abc123.vault.azure.net/"
    }
  }

  mock_resource "azurerm_user_assigned_identity" {
    defaults = {
      id           = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/agent-sites/providers/Microsoft.ManagedIdentity/userAssignedIdentities/one"
      client_id    = "00000000-0000-0000-0000-000000000003"
      principal_id = "00000000-0000-0000-0000-000000000004"
    }
  }

  mock_resource "azurerm_postgresql_flexible_server" {
    defaults = {
      id   = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/agent-sites/providers/Microsoft.DBforPostgreSQL/flexibleServers/agent-sites-abc123"
      fqdn = "agent-sites-abc123.postgres.database.azure.com"
    }
  }

  mock_resource "azurerm_storage_account" {
    defaults = {
      id                    = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/agent-sites/providers/Microsoft.Storage/storageAccounts/agentsitesabc123"
      primary_blob_endpoint = "https://agentsitesabc123.blob.core.windows.net/"
    }
  }

  mock_resource "azurerm_container_app_environment" {
    defaults = {
      id                = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/agent-sites/providers/Microsoft.App/managedEnvironments/agent-sites"
      static_ip_address = "10.80.0.10"
    }
  }

  mock_resource "azurerm_container_app_environment_certificate" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/agent-sites/providers/Microsoft.App/managedEnvironments/agent-sites/certificates/sites" }
  }

  mock_resource "azurerm_container_app" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/agent-sites/providers/Microsoft.App/containerApps/agent-sites" }
  }
}

mock_provider "random" {
  mock_resource "random_string" {
    defaults = { result = "abc123" }
  }
}

variables {
  image      = "example.azurecr.io/agent-sites:0.1.0"
  app_host   = "sites.example.com"
  sites_host = "example-sites.com"
  location   = "southeastasia"
}

run "first_apply" {
  assert {
    condition = { for item in azurerm_container_app.this.template[0].container[0].env : item.name => item.value if item.secret_name == null } == {
      APP_ORIGIN                = "https://sites.example.com"
      SITES_HOST                = "example-sites.com"
      PORT                      = "8080"
      TRUST_PROXY               = "1"
      DATABASE_URL              = "postgres://agent_sites@agent-sites-abc123.postgres.database.azure.com:5432/agent_sites?sslmode=verify-full"
      BLOBS                     = "azure"
      AZURE_STORAGE_ACCOUNT_URL = "https://agentsitesabc123.blob.core.windows.net"
      AZURE_STORAGE_CONTAINER   = "agent-sites"
      AZURE_CLIENT_ID           = "00000000-0000-0000-0000-000000000003"
    }
    error_message = "The container's settings changed, or a secret is among them."
  }

  assert {
    condition = { for item in azurerm_container_app.this.template[0].container[0].env : item.name => item.secret_name if item.secret_name != null } == {
      MASTER_KEY = "master-key"
      OWNER_KEY  = "owner-key"
      PGPASSWORD = "database-password"
    }
    error_message = "MASTER_KEY, OWNER_KEY and PGPASSWORD must come from Key Vault."
  }

  assert {
    condition     = alltrue([for secret in azurerm_container_app.this.secret : startswith(secret.key_vault_secret_id, "https://agent-sites-abc123.vault.azure.net/secrets/") && secret.value == null])
    error_message = "Secrets must be references to Key Vault, not values."
  }

  assert {
    condition     = !azurerm_storage_account.this.shared_access_key_enabled && azurerm_storage_account.this.public_network_access == "Disabled" && !azurerm_storage_account.this.allow_nested_items_to_be_public
    error_message = "Files must be reachable only through the private endpoint, with an identity."
  }

  assert {
    condition     = !azurerm_postgresql_flexible_server.this.public_network_access_enabled
    error_message = "The database must be private."
  }

  assert {
    condition     = toset([for role in azurerm_role_assignment.server_secrets : reverse(split("/", role.scope))[0]]) == toset(["master-key", "owner-key", "database-password"])
    error_message = "The server may read its own secrets and no others."
  }

  assert {
    condition     = azurerm_container_app.this.template[0].min_replicas == 2 && azurerm_container_app.this.template[0].max_replicas == 2 && !azurerm_container_app_environment.this.internal_load_balancer_enabled
    error_message = "Defaults: two containers, reachable from outside."
  }

  assert {
    condition     = length(azurerm_container_app_custom_domain.this) == 0
    error_message = "Without a certificate no domain can be bound yet."
  }

  assert {
    condition     = [for record in output.dns_records : "${record.type} ${record.name}"] == ["CNAME sites.example.com", "TXT asuid.sites.example.com", "CNAME *.example-sites.com", "TXT asuid.example-sites.com"]
    error_message = "DNS records are needed for the console and for all sites, and to prove ownership."
  }
}

run "second_apply" {
  variables {
    certificate_name = "sites"
    oidc = {
      issuer             = "https://login.example.com"
      client_id          = "client"
      client_secret_name = "oidc-client-secret"
      label              = "Example"
      allowed_domains    = ["example.com", "example.org"]
    }
  }

  assert {
    condition     = toset([for domain in azurerm_container_app_custom_domain.this : domain.name]) == toset(["sites.example.com", "*.example-sites.com"])
    error_message = "The console and all sites must be bound to the certificate."
  }

  assert {
    condition = {
      for item in azurerm_container_app.this.template[0].container[0].env : item.name => coalesce(item.secret_name, item.value) if startswith(item.name, "OIDC_")
      } == {
      OIDC_ISSUER          = "https://login.example.com"
      OIDC_CLIENT_ID       = "client"
      OIDC_CLIENT_SECRET   = "oidc-client-secret"
      OIDC_LABEL           = "Example"
      OIDC_ALLOWED_DOMAINS = "example.com,example.org"
    }
    error_message = "Sign-in settings must reach the container, the secret by reference."
  }
}

run "agent_access" {
  command = plan

  variables {
    agent_access = {
      url         = "https://access.example.com"
      id          = "sites"
      secret_name = "agent-access-secret"
    }
  }

  assert {
    condition = {
      for item in azurerm_container_app.this.template[0].container[0].env : item.name => coalesce(item.secret_name, item.value) if startswith(item.name, "AGENT_ACCESS_")
      } == {
      AGENT_ACCESS_URL    = "https://access.example.com"
      AGENT_ACCESS_ID     = "sites"
      AGENT_ACCESS_SECRET = "agent-access-secret"
    }
    error_message = "The settings must reach the container, the secret by reference."
  }
}

run "internal" {
  command = plan

  variables {
    internal              = true
    allowed_cidrs         = ["10.0.0.0/8"]
    container_registry_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/shared/providers/Microsoft.ContainerRegistry/registries/example"
  }

  assert {
    condition     = azurerm_container_app_environment.this.internal_load_balancer_enabled && azurerm_container_app_environment.this.public_network_access == "Disabled"
    error_message = "Nothing may be reachable from the internet."
  }

  assert {
    condition     = azurerm_container_app.this.registry[0].server == "example.azurecr.io" && azurerm_role_assignment.registry[0].role_definition_name == "AcrPull"
    error_message = "The image must be pulled with the server's identity."
  }
}

run "rejects_sites_on_the_console_domain" {
  command = plan

  variables {
    app_host   = "console.example.com"
    sites_host = "example.com"
  }

  expect_failures = [var.sites_host]
}
