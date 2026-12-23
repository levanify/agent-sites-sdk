data "azurerm_client_config" "current" {}

resource "azurerm_key_vault" "this" {
  name                       = local.unique_name
  resource_group_name        = azurerm_resource_group.this.name
  location                   = azurerm_resource_group.this.location
  tenant_id                  = data.azurerm_client_config.current.tenant_id
  sku_name                   = "standard"
  rbac_authorization_enabled = true
  purge_protection_enabled   = true
}

# Whoever applies this module writes the secrets and imports the certificate.
resource "azurerm_role_assignment" "deployer" {
  for_each = toset(["Key Vault Secrets Officer", "Key Vault Certificates Officer"])

  scope                = azurerm_key_vault.this.id
  role_definition_name = each.value
  principal_id         = data.azurerm_client_config.current.object_id
}

# Generated during apply and written straight to Key Vault. The values are in no plan, state file or
# output. A new value is generated on every run and ignored, because the version below stays 1.
# Never raise it for the master key: every stored site secret would become unreadable.
ephemeral "random_bytes" "secret" {
  for_each = local.generated_secrets
  length   = 32
}

resource "azurerm_key_vault_secret" "this" {
  for_each         = local.generated_secrets
  name             = each.key
  key_vault_id     = azurerm_key_vault.this.id
  content_type     = each.value
  value_wo         = each.key == "master-key" ? ephemeral.random_bytes.secret[each.key].base64 : ephemeral.random_bytes.secret[each.key].hex
  value_wo_version = 1

  depends_on = [azurerm_role_assignment.deployer]
}

# Read back, not passed along, so that a half-finished apply can be repeated: the database always
# gets the password that was stored.
ephemeral "azurerm_key_vault_secret" "database_password" {
  name         = azurerm_key_vault_secret.this["database-password"].name
  key_vault_id = azurerm_key_vault_secret.this["database-password"].key_vault_id
}

# The server's own identity: these secrets and the stored files, nothing else.
resource "azurerm_user_assigned_identity" "server" {
  name                = "${var.name}-server"
  resource_group_name = azurerm_resource_group.this.name
  location            = azurerm_resource_group.this.location
}

resource "azurerm_role_assignment" "server_secrets" {
  for_each = local.secret_names

  scope                = "${azurerm_key_vault.this.id}/secrets/${each.value}"
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.server.principal_id

  depends_on = [azurerm_key_vault_secret.this]
}

# A second identity, used by the platform and not by the server, reads the TLS certificate.
resource "azurerm_user_assigned_identity" "certificate" {
  name                = "${var.name}-certificate"
  resource_group_name = azurerm_resource_group.this.name
  location            = azurerm_resource_group.this.location
}

resource "azurerm_role_assignment" "certificate" {
  count = var.certificate_name == null ? 0 : 1

  scope                = "${azurerm_key_vault.this.id}/secrets/${var.certificate_name}"
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.certificate.principal_id
}
