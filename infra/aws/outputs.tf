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

output "certificate_dns_records" {
  description = "Create these first. The certificate is issued only once they exist, and renewed only while they do."
  value = [for option in aws_acm_certificate.this.domain_validation_options : {
    name  = option.resource_record_name
    type  = option.resource_record_type
    value = option.resource_record_value
  }]
}

output "dns_records" {
  description = "Create these to send visitors to the load balancer."
  value = [for host in [var.app_host, "*.${var.sites_host}"] : {
    name  = host
    type  = "CNAME"
    value = aws_lb.this.dns_name
  }]
}

output "owner_key_command" {
  description = "Prints the owner key. It is not used with agent_access."
  value       = "aws secretsmanager get-secret-value --secret-id ${aws_secretsmanager_secret.this["owner-key"].arn} --query SecretString --output text"
}

output "master_key_command" {
  description = "Prints the master key, so you can keep a copy somewhere safe."
  value       = "aws secretsmanager get-secret-value --secret-id ${aws_secretsmanager_secret.this["master-key"].arn} --query SecretString --output text"
}

output "log_group" {
  description = "CloudWatch log group of the server."
  value       = aws_cloudwatch_log_group.this.name
}
