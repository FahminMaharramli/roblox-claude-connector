local HttpService = game:GetService("HttpService")
local Selection = game:GetService("Selection")
local ChangeHistoryService = game:GetService("ChangeHistoryService")

local BRIDGE_URL = "http://127.0.0.1:38271"
local MAX_CHILDREN = 100

local toolbar = plugin:CreateToolbar("Claude Studio Connector")
local openButton = toolbar:CreateButton("ClaudeConnector", "Configure the Claude Studio connector", "")
openButton.ClickableWhenViewportHidden = true

local widgetInfo = DockWidgetPluginGuiInfo.new(
	Enum.InitialDockState.Float,
	false,
	false,
	360,
	190,
	300,
	150
)
local widget = plugin:CreateDockWidgetPluginGuiAsync("ClaudeStudioConnector", widgetInfo)
widget.Title = "Claude Studio Connector"

local root = Instance.new("Frame")
root.Size = UDim2.fromScale(1, 1)
root.BackgroundColor3 = Color3.fromRGB(35, 35, 35)
root.Parent = widget

local tokenBox = Instance.new("TextBox")
tokenBox.Size = UDim2.new(1, -24, 0, 34)
tokenBox.Position = UDim2.fromOffset(12, 12)
tokenBox.PlaceholderText = "Paste the bridge token"
tokenBox.Text = plugin:GetSetting("BridgeToken") or ""
tokenBox.ClearTextOnFocus = false
tokenBox.TextXAlignment = Enum.TextXAlignment.Left
tokenBox.Parent = root

local connectButton = Instance.new("TextButton")
connectButton.Size = UDim2.new(1, -24, 0, 34)
connectButton.Position = UDim2.fromOffset(12, 56)
connectButton.Text = "Save & Connect"
connectButton.Parent = root

local status = Instance.new("TextLabel")
status.Size = UDim2.new(1, -24, 0, 60)
status.Position = UDim2.fromOffset(12, 102)
status.BackgroundTransparency = 1
status.TextColor3 = Color3.fromRGB(220, 220, 220)
status.TextWrapped = true
status.TextXAlignment = Enum.TextXAlignment.Left
status.TextYAlignment = Enum.TextYAlignment.Top
status.Text = "Enter the token configured in your MCP client."
status.Parent = root

local token = tokenBox.Text
local connected = false

local function request(method, path, body)
	local headers = { Authorization = "Bearer " .. token }
	local options = {
		Url = BRIDGE_URL .. path,
		Method = method,
		Headers = headers,
	}
	if body then
		options.Headers["Content-Type"] = "application/json"
		options.Body = HttpService:JSONEncode(body)
	end
	local response = HttpService:RequestAsync(options)
	if not response.Success then
		error("Bridge returned HTTP " .. tostring(response.StatusCode))
	end
	if response.Body == "" then
		return nil
	end
	return HttpService:JSONDecode(response.Body)
end

local function splitPath(path)
	local parts = {}
	for part in string.gmatch(path, "[^%.]+") do
		table.insert(parts, part)
	end
	if #parts == 0 then
		error("Instance path is empty.")
	end
	return parts
end

local function resolvePath(path)
	local parts = splitPath(path)
	local current
	local index = 1
	if parts[1] == "game" then
		current = game
		index = 2
	elseif parts[1] == "Workspace" then
		current = workspace
		index = 2
	else
		current = game
	end

	for i = index, #parts do
		local matches = {}
		for _, child in ipairs(current:GetChildren()) do
			if child.Name == parts[i] then
				table.insert(matches, child)
			end
		end
		if #matches == 0 then
			error("No child named '" .. parts[i] .. "' under " .. current:GetFullName())
		end
		if #matches > 1 then
			error("Path is ambiguous at '" .. parts[i] .. "'; rename duplicate siblings first.")
		end
		current = matches[1]
	end
	return current
end

local function describeTree(instance, depth, maxDepth)
	local item = {
		name = instance.Name,
		className = instance.ClassName,
		path = instance:GetFullName(),
		children = {},
	}
	if depth >= maxDepth then
		item.hasMoreChildren = #instance:GetChildren() > 0
		return item
	end
	local children = instance:GetChildren()
	for i = 1, math.min(#children, MAX_CHILDREN) do
		table.insert(item.children, describeTree(children[i], depth + 1, maxDepth))
	end
	if #children > MAX_CHILDREN then
		item.truncatedChildren = #children - MAX_CHILDREN
	end
	return item
end

local function runCommand(command)
	local args = command.args or {}
	if command.tool == "get_selection" then
		local items = {}
		for _, instance in ipairs(Selection:Get()) do
			table.insert(items, {
				name = instance.Name,
				className = instance.ClassName,
				path = instance:GetFullName(),
			})
		end
		return items
	elseif command.tool == "get_instance_tree" then
		local instance = resolvePath(args.path)
		return describeTree(instance, 0, args.maxDepth or 3)
	elseif command.tool == "read_script" then
		local instance = resolvePath(args.path)
		if not instance:IsA("LuaSourceContainer") then
			error("The selected instance is not a Script, LocalScript, or ModuleScript.")
		end
		return { path = instance:GetFullName(), className = instance.ClassName, source = instance.Source }
	elseif command.tool == "write_script" then
		local instance = resolvePath(args.path)
		if not instance:IsA("LuaSourceContainer") then
			error("The selected instance is not a Script, LocalScript, or ModuleScript.")
		end
		if type(args.source) ~= "string" or #args.source > 100000 then
			error("Script source must be a string of at most 100 KB.")
		end
		ChangeHistoryService:SetWaypoint("Before Claude script edit")
		instance.Source = args.source
		ChangeHistoryService:SetWaypoint("After Claude script edit")
		return { path = instance:GetFullName(), written = true }
	elseif command.tool == "create_instance" then
		local allowed = {
			Part = true,
			Folder = true,
			Model = true,
			Attachment = true,
		}
		if not allowed[args.className] then
			error("Only Part, Folder, Model, and Attachment can be created.")
		end
		local parent = resolvePath(args.parentPath or "Workspace")
		local instance = Instance.new(args.className)
		instance.Name = args.name or args.className
		ChangeHistoryService:SetWaypoint("Before Claude instance creation")
		instance.Parent = parent
		ChangeHistoryService:SetWaypoint("After Claude instance creation")
		return { name = instance.Name, className = instance.ClassName, path = instance:GetFullName() }
	end
	error("Unknown command.")
end

local function respond(command, ok, value)
	local payload = { id = command.id, ok = ok }
	if ok then
		payload.data = value
	else
		payload.error = tostring(value)
	end
	request("POST", "/result", payload)
end

local function processCommand(command)
	local ok, result = pcall(runCommand, command)
	local sent, err = pcall(respond, command, ok, result)
	if not sent then
		warn("Claude connector could not send command result: " .. tostring(err))
	end
end

connectButton.Activated:Connect(function()
	local entered = tokenBox.Text
	if #entered < 16 then
		status.Text = "Token must be at least 16 characters."
		return
	end
	token = entered
	plugin:SetSetting("BridgeToken", token)
	connected = true
	status.Text = "Connected to local bridge. Keep this widget open."
end)

openButton.Click:Connect(function()
	widget.Enabled = not widget.Enabled
end)

task.spawn(function()
	while true do
		if connected then
			local ok, response = pcall(request, "GET", "/poll")
			if ok then
				if response.command then
					task.spawn(processCommand, response.command)
					status.Text = "Connected. Processing Studio requests."
				else
					status.Text = "Connected and waiting for Claude."
				end
			else
				connected = false
				status.Text = "Bridge connection failed: " .. tostring(response)
			end
		end
		task.wait(0.5)
	end
end)
