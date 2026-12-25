output "app_url" {
  description = "The console. Sign in here first."
  value       = "https://${var.app_host}"
}

output "mcp_url" {
  description = "Address to give to agents."
  value       = "https://${var.app_host}/mcp"
}

output "sites_url" {
  description = "Where sites appear."
  value       = "https://{name}.${var.sites_host}"
}

output "dns_records" {
  description = "Create these before the second apply. With internal = true, the A records belong in private DNS and Azure does not check the TXT records."
  value = flatten([for host in [var.app_host, var.sites_host] : [
    {
      name  = host == var.sites_host ? "*.${host}" : host
      type  = var.internal ? "A" : "CNAME"
      value = var.internal ? azurerm_container_app_environment.this.static_ip_address : azurerm_container_app.this.ingress[0].fqdn
    },
    {
      name  = "asuid.${host}"
      type  = "TXT"
      value = nonsensitive(azurerm_container_app.this.custom_domain_verification_id) # Public in DNS anyway.
    },
  ]])
}

output "key_vault_name" {
  description = "Holds the generated secrets, and the certificate and Agent Access secret you add."
  value       = azurerm_key_vault.this.name
}

output "owner_key_command" {
  description = "Prints the owner key. It is not used with agent_access."
  value       = "az keyvault secret show --vault-name ${azurerm_key_vault.this.name} --name owner-key --query value --output tsv"
}

output "master_key_command" {
  description = "Prints the master key, so you can keep a copy somewhere safe."
  value       = "az keyvault secret show --vault-name ${azurerm_key_vault.this.name} --name master-key --query value --output tsv"
}

output "virtual_network_id" {
  description = "Peer your own network with this one when internal is true."
  value       = azurerm_virtual_network.this.id
}
