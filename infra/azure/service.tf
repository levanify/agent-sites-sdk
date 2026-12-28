locals {
  port        = 8080
  unique_name = "${var.name}-${random_string.suffix.result}"

  generated_secrets = {
    master-key        = "Encrypts the secrets of sites and signs sessions. Back it up: it cannot be replaced."
    owner-key         = "Signs its holder in as the owner of the server."
    database-password = "Password of the database user agent_sites."
  }

  environment = merge(
    {
      APP_ORIGIN                = "https://${var.app_host}"
      SITES_HOST                = var.sites_host
      PORT                      = tostring(local.port)
      TRUST_PROXY               = "1"
      DATABASE_URL              = "postgres://${azurerm_postgresql_flexible_server.this.administrator_login}@${azurerm_postgresql_flexible_server.this.fqdn}:5432/${azurerm_postgresql_flexible_server_database.this.name}?sslmode=verify-full"
      BLOBS                     = "azure"
      AZURE_STORAGE_ACCOUNT_URL = trimsuffix(azurerm_storage_account.this.primary_blob_endpoint, "/")
      AZURE_STORAGE_CONTAINER   = azurerm_storage_container.this.name
      AZURE_CLIENT_ID           = azurerm_user_assigned_identity.server.client_id
    },
    var.oidc == null ? {} : { OIDC_ISSUER = var.oidc.issuer, OIDC_CLIENT_ID = var.oidc.client_id },
    try(var.oidc.label, null) == null ? {} : { OIDC_LABEL = var.oidc.label },
    length(try(var.oidc.allowed_domains, [])) == 0 ? {} : { OIDC_ALLOWED_DOMAINS = join(",", var.oidc.allowed_domains) },
    var.agent_access == null ? {} : { AGENT_ACCESS_URL = var.agent_access.url, AGENT_ACCESS_ID = var.agent_access.id },
  )

  # Environment variable to name in the key vault.
  secret_names = merge(
    {
      MASTER_KEY = "master-key"
      OWNER_KEY  = "owner-key"
      PGPASSWORD = "database-password"
    },
    var.oidc == null ? {} : { OIDC_CLIENT_SECRET = var.oidc.client_secret_name },
    var.agent_access == null ? {} : { AGENT_ACCESS_SECRET = var.agent_access.secret_name },
  )
}

# Vault, database and storage names must be unique across all of Azure.
resource "random_string" "suffix" {
  length  = 6
  upper   = false
  special = false
}

resource "azurerm_resource_group" "this" {
  name     = var.name
  location = var.location
}

resource "azurerm_log_analytics_workspace" "this" {
  name                = var.name
  resource_group_name = azurerm_resource_group.this.name
  location            = azurerm_resource_group.this.location
  sku                 = "PerGB2018"
  retention_in_days   = var.log_retention_days
}

resource "azurerm_container_app_environment" "this" {
  name                           = var.name
  resource_group_name            = azurerm_resource_group.this.name
  location                       = azurerm_resource_group.this.location
  logs_destination               = "log-analytics"
  log_analytics_workspace_id     = azurerm_log_analytics_workspace.this.id
  infrastructure_subnet_id       = azurerm_subnet.containers.id
  internal_load_balancer_enabled = var.internal
  public_network_access          = var.internal ? "Disabled" : "Enabled"

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.certificate.id]
  }

  workload_profile {
    name                  = "Consumption"
    workload_profile_type = "Consumption"
  }

  lifecycle {
    ignore_changes = [infrastructure_resource_group_name] # Azure picks one.
  }
}

resource "azurerm_role_assignment" "registry" {
  count = var.container_registry_id == null ? 0 : 1

  scope                = var.container_registry_id
  role_definition_name = "AcrPull"
  principal_id         = azurerm_user_assigned_identity.server.principal_id
}

resource "azurerm_container_app" "this" {
  name                         = var.name
  resource_group_name          = azurerm_resource_group.this.name
  container_app_environment_id = azurerm_container_app_environment.this.id
  workload_profile_name        = "Consumption"
  revision_mode                = "Single"

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.server.id]
  }

  dynamic "registry" {
    for_each = var.container_registry_id[*]
    content {
      server   = split("/", var.image)[0]
      identity = azurerm_user_assigned_identity.server.id
    }
  }

  dynamic "secret" {
    for_each = local.secret_names
    content {
      name                = secret.value
      key_vault_secret_id = "${azurerm_key_vault.this.vault_uri}secrets/${secret.value}"
      identity            = azurerm_user_assigned_identity.server.id
    }
  }

  ingress {
    # "External" to the environment: with internal = true that still means the private network only.
    external_enabled = true
    target_port      = local.port

    traffic_weight {
      latest_revision = true
      percentage      = 100
    }

    dynamic "ip_security_restriction" {
      for_each = var.allowed_cidrs
      content {
        name             = "allowed-${ip_security_restriction.key}"
        action           = "Allow"
        ip_address_range = ip_security_restriction.value
      }
    }
  }

  template {
    min_replicas = var.replicas
    max_replicas = var.replicas

    container {
      name   = "server"
      image  = var.image
      cpu    = var.cpu
      memory = "${var.cpu * 2}Gi"

      dynamic "env" {
        for_each = local.environment
        content {
          name  = env.key
          value = env.value
        }
      }

      dynamic "env" {
        for_each = local.secret_names
        content {
          name        = env.key
          secret_name = env.value
        }
      }

      startup_probe {
        transport               = "HTTP"
        port                    = local.port
        path                    = "/healthz"
        interval_seconds        = 5
        failure_count_threshold = 10
      }

      readiness_probe {
        transport = "HTTP"
        port      = local.port
        path      = "/healthz"
      }

      liveness_probe {
        transport = "HTTP"
        port      = local.port
        path      = "/healthz"
      }
    }
  }

  depends_on = [
    azurerm_private_endpoint.files,
    azurerm_role_assignment.files,
    azurerm_role_assignment.registry,
    azurerm_role_assignment.server_secrets,
  ]
}

resource "azurerm_container_app_environment_certificate" "this" {
  count = var.certificate_name == null ? 0 : 1

  name                         = var.certificate_name
  container_app_environment_id = azurerm_container_app_environment.this.id

  # No version in the address, so a renewed certificate in the vault is picked up by itself.
  certificate_key_vault {
    identity            = azurerm_user_assigned_identity.certificate.id
    key_vault_secret_id = "${azurerm_key_vault.this.vault_uri}secrets/${var.certificate_name}"
  }

  depends_on = [azurerm_role_assignment.certificate]
}

resource "azurerm_container_app_custom_domain" "this" {
  for_each = var.certificate_name == null ? toset([]) : toset([var.app_host, "*.${var.sites_host}"])

  name                                     = each.value
  container_app_id                         = azurerm_container_app.this.id
  container_app_environment_certificate_id = azurerm_container_app_environment_certificate.this[0].id
  certificate_binding_type                 = "SniEnabled"
}
