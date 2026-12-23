resource "azurerm_postgresql_flexible_server" "this" {
  name                = local.unique_name
  resource_group_name = azurerm_resource_group.this.name
  location            = azurerm_resource_group.this.location
  version             = "17"
  sku_name            = var.database_sku

  administrator_login               = "agent_sites"
  administrator_password_wo         = ephemeral.azurerm_key_vault_secret.database_password.value
  administrator_password_wo_version = 1

  storage_mb            = 32768
  auto_grow_enabled     = true
  backup_retention_days = var.backup_retention_days

  delegated_subnet_id           = azurerm_subnet.database.id
  private_dns_zone_id           = azurerm_private_dns_zone.this["database"].id
  public_network_access_enabled = false

  depends_on = [azurerm_private_dns_zone_virtual_network_link.this]

  lifecycle {
    prevent_destroy = true
    ignore_changes  = [zone] # Azure picks one.
  }
}

resource "azurerm_postgresql_flexible_server_database" "this" {
  name      = "agent_sites"
  server_id = azurerm_postgresql_flexible_server.this.id
}

resource "azurerm_storage_account" "this" {
  name                            = replace(local.unique_name, "-", "")
  resource_group_name             = azurerm_resource_group.this.name
  location                        = azurerm_resource_group.this.location
  account_tier                    = "Standard"
  account_replication_type        = var.storage_replication
  min_tls_version                 = "TLS1_2"
  allow_nested_items_to_be_public = false
  shared_access_key_enabled       = false
  public_network_access           = "Disabled"

  blob_properties {
    delete_retention_policy {
      days = var.backup_retention_days
    }
    container_delete_retention_policy {
      days = var.backup_retention_days
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "azurerm_storage_container" "this" {
  name               = "agent-sites"
  storage_account_id = azurerm_storage_account.this.id
}

resource "azurerm_role_assignment" "files" {
  scope                = azurerm_storage_account.this.id
  role_definition_name = "Storage Blob Data Contributor"
  principal_id         = azurerm_user_assigned_identity.server.principal_id
}
