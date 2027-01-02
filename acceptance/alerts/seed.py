from apps.users.models import User
from apps.organizations_ext.models import Organization
from apps.projects.models import Project, ProjectKey
from apps.api_tokens.models import APIToken

user = User.objects.create_user("a@example.com", "x" * 16)
org = Organization.objects.create(name="acme")
org.add_user(user)
project = Project.objects.create(name="shop", organization=org, platform="node")
key = ProjectKey.objects.filter(project=project).first() or ProjectKey.objects.create(project=project)
token = APIToken.objects.create(user=user, label="zforge", scopes=0)
token.scopes = getattr(APIToken.scopes, "event:read")
token.save()
print("OUT", org.slug, project.slug, project.id, key.public_key.hex, token.token)
