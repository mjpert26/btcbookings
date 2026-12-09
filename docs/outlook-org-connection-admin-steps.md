# Outlook organization connection: setup steps for the Microsoft 365 admin

BTC Bookings normally reads and writes each rep's Outlook calendar with that rep's own sign-in
(delegated permissions). A rep who has never signed in cannot be booked. The Outlook
organization connection lets the app reach the calendars of an approved group of reps
without each rep signing in, using the app's own identity (application permissions, client
credentials grant).

Access is limited to the members of one mail-enabled security group by Exchange Online
RBAC for Applications. The app never gets tenant-wide calendar access.

How the app decides, per rep:

1. If the rep connected Outlook themselves and that connection is healthy, the app uses it.
   This always wins.
2. Otherwise, if the `OUTLOOK_ORG_CONNECTION` switch is on and the rep's mailbox passed the
   access check, the app uses the organization connection.
3. Otherwise the rep is not bookable, exactly as today.

If Microsoft 365 refuses access to a mailbox (the rep is not in the group), that rep is
marked "denied" and is not offered as a host. Other reps are not affected. Denied mailboxes
are checked again every 6 hours.

## Before you start

You need:

- Global Administrator, or both Application Administrator (Entra) and Exchange Administrator
  with membership in the Exchange **Organization Management** role group.
- The Exchange Online PowerShell module (`Install-Module ExchangeOnlineManagement`).
- Optional, for the Teams fallback in step 4: the Microsoft Teams PowerShell module
  (`Install-Module MicrosoftTeams`).
- The application (client) ID of the BTC Bookings app. It is the value of `ENTRA_CLIENT_ID`
  in the app's Vercel environment. Ask the app owner for the ID; it is not a secret. Never
  copy or paste the client secret (`ENTRA_CLIENT_SECRET`) anywhere in these steps.

## Step 1. Check the app registration (Entra admin center)

1. Go to **Entra admin center > Identity > Applications > App registrations > All
   applications** and open the BTC Bookings app whose **Application (client) ID** equals
   `ENTRA_CLIENT_ID`.
2. Open **Certificates & secrets**. Confirm that a client secret exists and note its
   **Expires** date. The organization connection uses the same secret as sign-in. Put a
   reminder in your calendar to rotate it before it expires; when it expires, sign-in and the
   organization connection both stop working.
3. Open **API permissions**. Leave the existing **delegated** permissions (User.Read,
   Calendars.ReadWrite, OnlineMeetings.ReadWrite, openid, profile, email, offline_access) as
   they are.

**Do not add the Microsoft Graph application permission `Calendars.ReadWrite` (or
`Calendars.Read`) here, and do not grant admin consent for it.** Calendar access is granted
in step 3 with Exchange Online RBAC for Applications, which is scoped to the group. An
application permission granted in Entra is tenant-wide, and Microsoft documents that Entra
grants and RBAC for Applications grants are added together: with both, the app could read
and write every mailbox in the tenant, and the group scope has no effect.

If `Calendars.ReadWrite` or `Calendars.Read` already appears under **Application**
permissions (type "Application"), select it, choose **Remove permission**, and confirm. Then,
in **Enterprise applications > BTC Bookings > Permissions**, check that no Graph calendar
application permission remains with admin consent.

The app does not need `User.Read.All`: it finds each mailbox by the Entra object ID it
stores at sign-in, or by the rep's email address (UPN).

4. Go to **Enterprise applications**, open **BTC Bookings**, and note two values from the
   **Overview** page. Use the Enterprise applications page, not App registrations: the
   object ID differs between the two.
   - **Application ID** (the same as `ENTRA_CLIENT_ID`), below called `<APP_ID>`.
   - **Object ID** (the service principal object ID), below called `<SP_OBJECT_ID>`.

## Step 2. Create the group of bookable reps

1. In the **Exchange admin center > Recipients > Groups**, choose **Add a group** and create a
   **Mail-enabled security** group:
   - Name: `BTC Bookings Hosts`
   - Email address: for example `btc-bookings-hosts@bigthinkcapital.com`
2. Add every rep who should be bookable as a **direct member**. Nested groups are not
   supported: members of a group inside this group are treated as out of scope.

PowerShell alternative:

```powershell
Connect-ExchangeOnline
New-DistributionGroup -Name "BTC Bookings Hosts" -Type Security -PrimarySmtpAddress btc-bookings-hosts@bigthinkcapital.com
Add-DistributionGroupMember -Identity "BTC Bookings Hosts" -Member rep1@bigthinkcapital.com
```

## Step 3. Grant scoped calendar access with RBAC for Applications (Exchange Online PowerShell)

```powershell
Connect-ExchangeOnline

# 1. A pointer in Exchange to the app's service principal (IDs from step 1.4).
New-ServicePrincipal -AppId <APP_ID> -ObjectId <SP_OBJECT_ID> -DisplayName "BTC Bookings"

# 2. A management scope that contains only the direct members of the group.
$dn = (Get-Group "BTC Bookings Hosts").DistinguishedName
New-ManagementScope -Name "BTC Bookings Hosts" -RecipientRestrictionFilter "MemberOfGroup -eq '$dn'"

# 3. Calendar read and write, limited to that scope.
New-ManagementRoleAssignment -Name "BTC Bookings Calendars" -App <SP_OBJECT_ID> -Role "Application Calendars.ReadWrite" -CustomResourceScope "BTC Bookings Hosts"
```

Verify with a rep who is in the group and a person who is not:

```powershell
Test-ServicePrincipalAuthorization -Identity <SP_OBJECT_ID> -Resource rep1@bigthinkcapital.com
Test-ServicePrincipalAuthorization -Identity <SP_OBJECT_ID> -Resource someone.else@bigthinkcapital.com
```

The row for `Application Calendars.ReadWrite` must show `InScope` **True** for the rep and
**False** for the other person. This test ignores permissions granted in Entra, so also
confirm step 1 (no tenant-wide calendar application permission).

Changes to RBAC for Applications take 30 minutes to 2 hours to reach Microsoft Graph,
because Exchange caches app permissions. Adding or removing a rep from the group takes the
same time to apply.

Legacy alternative (not recommended): before RBAC for Applications, the way to restrict an
app was to grant the Entra application permission `Calendars.ReadWrite` with admin consent
and restrict it with `New-ApplicationAccessPolicy -AccessRight RestrictAccess -AppId <APP_ID>
-PolicyScopeGroupId btc-bookings-hosts@bigthinkcapital.com`. Microsoft has replaced
Application Access Policies with RBAC for Applications. Do not combine the two for this app.

## Step 4 (optional). Teams meetings

The app creates Teams meetings by creating the Outlook event with "Teams meeting" turned on.
This needs no extra permission, and Microsoft 365 normally adds the Teams link to the event.

If, after go-live, Teams bookings for reps on the organization connection have no Teams
link (Admin > Errors shows "OrgTeamsMeetingMissing"), set up the fallback the app tries next,
which creates the meeting through the Graph online meetings API:

1. In **App registrations > BTC Bookings > API permissions**, add the Microsoft Graph
   **Application** permission `OnlineMeetings.ReadWrite.All` and choose **Grant admin
   consent**. This permission is restricted by the Teams policy below; on its own it does
   not allow anything.
2. Create a Teams application access policy and grant it to the members of the group:

```powershell
Connect-MicrosoftTeams
New-CsApplicationAccessPolicy -Identity "BTC-Bookings-Meetings" -AppIds "<APP_ID>" -Description "BTC Bookings Teams meetings"

Connect-ExchangeOnline
Get-DistributionGroupMember -Identity "BTC Bookings Hosts" -ResultSize Unlimited |
  ForEach-Object { Grant-CsApplicationAccessPolicy -PolicyName "BTC-Bookings-Meetings" -Identity $_.ExternalDirectoryObjectId }
```

Run the grant again for reps added to the group later. Policy changes take up to 30 minutes
to apply.

If both ways fail for a booking, the Outlook event is still created and the booking keeps
the Teams location without a link; an error is logged in Admin > Errors so the host can call
the invitee or send a link.

## Step 5. Turn it on in BTC Bookings

Wait at least 30 minutes after step 3 (up to 2 hours).

1. Sign in to BTC Bookings as an admin and open **Admin > Settings**.
2. In **Outlook organization connection**, set **Outlook organization connection** to **On**
   and choose **Set here**.
3. Choose **Check organization calendar access**. The app checks every active user's mailbox
   with one read of their calendar (`GET /users/{id}/calendar?$select=id`).
4. Reload the page after a few minutes and confirm in the **Health** panel:
   - **App-only token** is **OK**. "Failed" with `invalid_client` means the client secret is
     wrong or expired.
   - **Tenant-wide app permissions** shows **None** (or only `OnlineMeetings.ReadWrite.All`
     if you did step 4). If it lists `Calendars.ReadWrite` or `Calendars.Read`, remove that
     permission as described in step 1.
   - **accessible** is the number of reps in the group who have an app account, and
     **denied** includes everyone else.
5. Reps who became accessible are synced within a few minutes and are then offered as hosts.
   Their team memberships that were waiting for Outlook ("Pending onboarding") become active.
   Admin > Users shows them as "Connected (organization)".

After that, the app re-checks mailboxes by itself: unknown and denied mailboxes every 6 hours,
accessible ones once a day. Use the button after you change the group if you do not want to
wait.

Known differences from a rep's own connection:

- Busy times are refreshed every 15 minutes (the rep's own connection also gets instant
  change notifications). Every booking still checks the rep's live free/busy before it is
  confirmed.
- A rep who later connects Outlook themselves switches to their own connection
  automatically.

## Rollback

To stop immediately (takes effect within about 30 seconds, no deploy):

1. **Admin > Settings > Outlook organization connection**: set it to **Off**, or choose
   **Remove** if it was only set there. Reps without their own connection stop being offered
   as hosts. Bookings already made keep their Outlook events.

To remove the access in Microsoft 365:

```powershell
Connect-ExchangeOnline
Remove-ManagementRoleAssignment -Identity "BTC Bookings Calendars"
Remove-ManagementScope -Identity "BTC Bookings Hosts"
Remove-ServicePrincipal -Identity <SP_OBJECT_ID>
```

If you did step 4, also remove the Teams policy and the permission (run the unassign step
before you remove reps from the group, or unassign removed reps one by one):

```powershell
Connect-MicrosoftTeams
Connect-ExchangeOnline
# Unassign the policy from the reps it was granted to, then delete it.
Get-DistributionGroupMember -Identity "BTC Bookings Hosts" -ResultSize Unlimited |
  ForEach-Object { Grant-CsApplicationAccessPolicy -PolicyName $null -Identity $_.ExternalDirectoryObjectId }
Remove-CsApplicationAccessPolicy -Identity "BTC-Bookings-Meetings"
```

Then remove `OnlineMeetings.ReadWrite.All` from **App registrations > BTC Bookings > API
permissions**. The delegated permissions used for sign-in must stay.

## References

- Role Based Access Control for Applications in Exchange Online:
  https://learn.microsoft.com/en-us/exchange/permissions-exo/application-rbac
- Configure an application access policy (online meetings):
  https://learn.microsoft.com/en-us/graph/cloud-communication-online-meeting-application-access-policy
