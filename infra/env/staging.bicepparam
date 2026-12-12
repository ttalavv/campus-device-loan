using '../main.bicep'

// Non-secret configuration for the staging environment.
// The M2M client secret is read from an environment variable at deploy time - never committed:
//   PowerShell:  $env:AUTH0_M2M_CLIENT_SECRET = '<secret>'
param environmentName = 'staging'
param location = 'uksouth'
param staticWebAppLocation = 'westeurope'
param auth0Domain = 'YOUR-TENANT.eu.auth0.com'
param auth0Audience = 'https://cdl-api'
param auth0M2mClientId = 'YOUR-M2M-CLIENT-ID'
param auth0M2mClientSecret = readEnvironmentVariable('AUTH0_M2M_CLIENT_SECRET')
param alertEmail = 'YOUR-EMAIL@example.com'
param maxScaleOutInstances = 5
